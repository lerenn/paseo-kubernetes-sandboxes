import { readFileSync } from "node:fs";
import { request } from "node:https";

const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";

export function inCluster() {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? process.env.KUBERNETES_SERVICE_PORT ?? "443";
  if (!host) throw new Error("Kubernetes service address is missing.");
  const authority = host.includes(":") ? `[${host}]` : host;
  const ca = readFileSync(`${serviceAccount}/ca.crt`);
  return {
    authority: `${authority}:${port}`,
    ca,
    token: () => readFileSync(`${serviceAccount}/token`, "utf8").trim(),
  };
}

export class KubernetesError extends Error {
  constructor(method, status, authorizationDenied = false) {
    super(`Kubernetes ${method} request failed (HTTP ${status}).`);
    this.status = status;
    this.authorizationDenied = authorizationDenied;
  }
}

// Kubernetes reports both authorization and admission denials as HTTP 403.
export function isAuthorizationDenial(body) {
  try {
    const { kind, reason, message } = JSON.parse(body);
    return kind === "Status" && reason === "Forbidden" && typeof message === "string" &&
      /: User "[^"]+" cannot (?:get|create|delete|list|patch) resource "pods" in API group "" in the namespace "[^"]+"(?:$|:)/.test(message);
  } catch {
    return false;
  }
}

export function sandboxOperationError(error) {
  if (error instanceof KubernetesError) {
    if (error.authorizationDenied) {
      return { status: 403, error: "The controller lacks Kubernetes permission to manage sandbox pods. Ask the cluster administrator to check its Role and RoleBinding." };
    }
    if (error.status === 403 || error.status === 422) {
      return { status: error.status, error: "Kubernetes rejected the sandbox pod request. Ask the cluster administrator to check admission policy, the pod configuration and controller permissions." };
    }
  }
  return { status: 503, error: "Sandbox operation failed. Check controller permissions and cluster availability." };
}

export function kubeClient({ namespace, connection }) {
  const base = `https://${connection.authority}/api/v1/namespaces/${encodeURIComponent(namespace)}`;
  const appsBase = `https://${connection.authority}/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}`;
  const leasesBase = `https://${connection.authority}/apis/coordination.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/leases`;
  async function callFrom(resourceBase, method, path, body, contentType = "application/json") {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(resourceBase + path, {
        method,
        ca: connection.ca,
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${connection.token()}`,
          accept: "application/json",
          ...(payload ? { "content-type": contentType, "content-length": Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        if (res.statusCode === 403) {
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size <= 16_384) chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => reject(new KubernetesError(method, 403,
            size <= 16_384 && isAuthorizationDenial(Buffer.concat(chunks).toString("utf8")))));
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new KubernetesError(method, res.statusCode));
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
          catch (error) { reject(error); }
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  }
  const call = (method, path, body, contentType) => callFrom(base, method, path, body, contentType);
  const callLease = (method, path, body, contentType) => callFrom(leasesBase, method, path, body, contentType);
  const ignoreNotFound = (error) => {
    if (error instanceof KubernetesError && error.status === 404) return null;
    throw error;
  };
  const podPath = (name) => `/pods/${encodeURIComponent(name)}`;
  const configMapPath = (name) => `/configmaps/${encodeURIComponent(name)}`;
  return {
    getConfigMap: (name) => call("GET", configMapPath(name)),
    saveConfigMapData: (record, data) => call("PATCH", configMapPath(record.metadata.name), {
      metadata: { resourceVersion: record.metadata.resourceVersion },
      data,
    }, "application/merge-patch+json"),
    getReplicaSet: (name) => callFrom(appsBase, "GET", `/replicasets/${encodeURIComponent(name)}`).catch(ignoreNotFound),
    getService: (name) => call("GET", `/services/${encodeURIComponent(name)}`),
    getLease: (name) => callLease("GET", `/${encodeURIComponent(name)}`).catch(ignoreNotFound),
    createLease: (lease) => callLease("POST", "", lease),
    replaceLease: (name, lease) => callLease("PUT", `/${encodeURIComponent(name)}`, lease),
    deleteLease: (name, lease) => callLease("DELETE", `/${encodeURIComponent(name)}`, {
      apiVersion: "v1", kind: "DeleteOptions",
      preconditions: {
        ...(lease?.metadata?.uid && { uid: lease.metadata.uid }),
        ...(lease?.metadata?.resourceVersion && { resourceVersion: lease.metadata.resourceVersion }),
      },
    }).catch(ignoreNotFound),
    async *listLeases(labelSelector) {
      const params = new URLSearchParams({ limit: "100", ...(labelSelector ? { labelSelector } : {}) });
      for (;;) {
        const page = await callLease("GET", `?${params}`);
        yield* page.items;
        if (!page.metadata.continue) return;
        params.set("continue", page.metadata.continue);
      }
    },
    // An Event on a pod, or on another object given as { apiVersion, kind, metadata: { name } }, as
    // `kubectl get events` shows it (and `kubectl describe` for objects given with their uid).
    createEvent: (target, reason, message, type = "Warning") => {
      const now = new Date().toISOString();
      const { apiVersion = "v1", kind = "Pod", metadata: { name, uid } } = target;
      return call("POST", "/events", {
        apiVersion: "v1", kind: "Event",
        metadata: { generateName: `${name}.` },
        involvedObject: { apiVersion, kind, name, ...(uid && { uid }), namespace },
        type, reason, message: message.slice(0, 1024),
        firstTimestamp: now, lastTimestamp: now, count: 1,
        source: { component: "paseo-sandbox-controller" },
      });
    },
    getPod: (name) => call("GET", podPath(name)).catch(ignoreNotFound),
    createPod: (pod) => call("POST", "/pods", pod),
    claimPod: (pod, labels, annotations) => call("PATCH", podPath(pod.metadata.name), {
      metadata: { resourceVersion: pod.metadata.resourceVersion, uid: pod.metadata.uid, labels, annotations },
    }, "application/merge-patch+json"),
    removeFinalizer: (pod, finalizer) => call("PATCH", podPath(pod.metadata.name), {
      metadata: {
        resourceVersion: pod.metadata.resourceVersion,
        uid: pod.metadata.uid,
        finalizers: pod.metadata.finalizers.filter((value) => value !== finalizer),
      },
    }, "application/merge-patch+json").catch(ignoreNotFound),
    deletePod: (pod, compareVersion = false) => call("DELETE", podPath(pod.metadata.name), {
      apiVersion: "v1",
      kind: "DeleteOptions",
      preconditions: { uid: pod.metadata.uid, ...(compareVersion && { resourceVersion: pod.metadata.resourceVersion }) },
    }).catch(ignoreNotFound),
    async *listPods(selector) {
      const params = new URLSearchParams({ labelSelector: selector, limit: "100" });
      for (;;) {
        const page = await call("GET", `/pods?${params}`);
        yield* page.items;
        if (!page.metadata.continue) return;
        params.set("continue", page.metadata.continue);
      }
    },
  };
}
