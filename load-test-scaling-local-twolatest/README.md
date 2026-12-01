# Load Test Scaling — Local Demo + Multi-Cluster Kubernetes Registry

This version preserves the original CSV/HPA demo and adds a **real Kubernetes connection and read-only inventory layer** for multiple Azure AKS and on-prem clusters. It is designed to register 40+ clusters. There is no hard-coded 40-cluster limit.

> **Important safety boundary:** CSV Preview / Apply Changes (Demo) / Rollback All still use the original in-memory mock workloads. They do NOT scale real Kubernetes resources. The new cluster registry can securely store kubeconfigs, test connectivity, and read HPA, Deployment, and Argo Rollout inventory. Real write operations are intentionally not enabled in this release.

## Requirements

- Node.js 18 or newer
- `kubectl` installed and available on `PATH` (or set `KUBECTL_PATH`)
- Network/VPN access from this computer to the Kubernetes API endpoints
- A kubeconfig for each cluster, preferably scoped to a dedicated least-privilege service account
- For AKS kubeconfigs using exec authentication, the required Azure CLI / `kubelogin` tooling and login must already be available to the same OS account running this app

Check tools:

```bash
node --version
npm --version
kubectl version --client
```

No npm dependencies are required.

## Start locally

macOS / Linux:

```bash
npm start
```

Windows PowerShell:

```powershell
npm start
```

Open **http://127.0.0.1:8080**. To change the port:

```bash
PORT=8090 npm start
```

PowerShell:

```powershell
$env:PORT=8090; npm start
```

The server binds to `127.0.0.1` by default. Do not set `HOST=0.0.0.0` or expose this app to a network without adding strong authentication, TLS, CSRF protection, and an appropriate reverse proxy.

## Register AKS and on-prem clusters

1. Open **Multi-Cluster Kubernetes Connections**.
2. Enter a unique cluster name, region/site, connection type (AKS / On-Prem / Other), and environment.
3. Select that cluster's kubeconfig file and click **Register cluster**.
4. Click **Test**. The backend invokes `kubectl get nodes -o json` using the stored kubeconfig and reports node readiness/version.
5. Click **Read inventory** to retrieve all namespaces' HPAs, Deployments, Argo Rollouts, and pod status. Pod status includes phase, ready containers, restart count, node, pod IP, and reported reason.
6. Repeat for each of your clusters. The registry is not limited to the eight demo cluster labels; it supports 40 or more registered entries.

The kubeconfig is sent to the local backend once during registration. It is encrypted using AES-256-GCM before being written to disk. The backend stores ciphertext under `data/kubeconfigs/`, uses restrictive file permissions where supported, and never returns kubeconfig contents in API responses. The local encryption key is generated in `data/kubeconfig.key` with mode 0600 if `KUBECONFIG_ENCRYPTION_KEY` is not supplied. The `data/` directory is gitignored.

**Back up the encryption key securely.** If you lose `data/kubeconfig.key`, the encrypted kubeconfigs cannot be decrypted. For a more durable deployment, provide `KUBECONFIG_ENCRYPTION_KEY` from a secrets manager / Key Vault and protect backups of that key separately from the encrypted files.

### Credential guidance

- Do not use cluster-admin kubeconfigs for routine inventory.
- Use a dedicated identity with only the required read permissions.
- For AKS, prefer Microsoft Entra ID / `kubelogin` rather than long-lived static tokens.
- For on-prem, prefer short-lived certificates or a managed identity mechanism supported by your cluster.
- Kubeconfig `exec` authentication plugins execute local programs. Only register kubeconfigs from trusted administrators and review their `users[].user.exec` configuration.
- The app does not upload credentials to a cloud service; they remain on this machine.

## API endpoints

### Kubernetes cluster registry

- `GET /api/k8s/clusters` — list registered cluster metadata; never includes credential contents.
- `POST /api/k8s/clusters` — register a cluster. JSON body: `name`, `region`, `type`, `environment`, `kubeconfigBase64`.
- `POST /api/k8s/clusters/:id/test` — test API connectivity and list nodes.
- `GET /api/k8s/clusters/:id/inventory` — read HPA, Deployment, Argo Rollout, and Pod inventory across namespaces, including pod phase/readiness/restarts/node/IP.
- `DELETE /api/k8s/clusters/:id` — remove cluster metadata and its encrypted kubeconfig.

Example registration request (base64 encode a local kubeconfig first):

```bash
base64 < ./kubeconfig.yaml | tr -d '\n' > /tmp/kubeconfig.b64
B64="$(cat /tmp/kubeconfig.b64)"
curl -X POST http://127.0.0.1:8080/api/k8s/clusters \
  -H 'Content-Type: application/json' \
  --data "{\"name\":\"aks-east-prod-01\",\"region\":\"East\",\"type\":\"AKS\",\"environment\":\"Production\",\"kubeconfigBase64\":\"$B64\"}"
rm -f /tmp/kubeconfig.b64
```

Do not paste the kubeconfig or its base64 contents into tickets, chat, shell history, or source control. The browser form is the preferred registration path for local use.

### Existing demo endpoints

- `GET /api/health` — server health and mock-mode note
- `GET /api/clusters` — sample demo cluster labels
- `GET /api/sessions` — demo sessions created since server start
- `POST /api/sessions` — raw CSV (`Content-Type: text/csv`) to create a mock preview
- `GET /api/sessions/:id` — get mock session details
- `POST /api/sessions/:id/apply` — simulate scaling
- `POST /api/sessions/:id/rollback` — simulate restoring original mock values

## Kubernetes RBAC for inventory

The identity in each kubeconfig needs read-only access to nodes and the relevant workload resources. Example cluster role for inventory (adjust to your organization):

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: load-test-inventory-reader
rules:
  - apiGroups: [""]
    resources: ["nodes"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list"]
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list"]
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["get", "list"]
  - apiGroups: ["argoproj.io"]
    resources: ["rollouts"]
    verbs: ["get", "list"]
```

Bind the ClusterRole to the dedicated service account / user in each cluster. If Argo Rollouts is not installed, the inventory endpoint treats that resource as absent. If RBAC denies access to Pods, HPA, or Deployment inventory, the request reports an error; grant the missing read permissions. Pod inventory is read-only and does not delete or modify pods.

## Local demo CSV

```csv
cluster,namespace,microservice,targetReplicas,hpaMinReplicas,hpaMaxReplicas
aks-east-01,production,payment-service,20,20,20
aks-west-02,production,order-service,15,15,15
aks-sc-01,production,checkout-service,12,12,12
onprem-al-01,production,inventory-service,18,18,18
```

## Current limitations / next implementation step

- Cluster registry and read-only inventory are real `kubectl` operations.
- The current CSV preview/apply/rollback path remains mock-only and is separate from the real cluster inventory.
- Cluster metadata and encrypted kubeconfigs persist on disk; demo sessions remain in memory and reset on server restart.
- A production multi-cluster scaler still needs an explicit per-cluster apply/rollback workflow, durable pre-change snapshots, least-privilege write RBAC, concurrency locks, idempotent retries, audit history, GitOps coordination, verification, and a rollback watchdog. It should be implemented and security-reviewed before enabling writes.
