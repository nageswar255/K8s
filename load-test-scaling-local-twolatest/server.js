const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const sessions = new Map();
const DATA_DIR = path.join(ROOT, 'data');
const KUBECONFIG_DIR = path.join(DATA_DIR, 'kubeconfigs');
const CLUSTER_DB = path.join(DATA_DIR, 'clusters.json');
const KEY_FILE = path.join(DATA_DIR, 'kubeconfig.key');
fs.mkdirSync(KUBECONFIG_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(DATA_DIR, 0o700); fs.chmodSync(KUBECONFIG_DIR, 0o700); } catch {}
function getEncryptionKey() {
  if (process.env.KUBECONFIG_ENCRYPTION_KEY) {
    const key = Buffer.from(process.env.KUBECONFIG_ENCRYPTION_KEY, 'base64');
    if (key.length !== 32) throw new Error('KUBECONFIG_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    return key;
  }
  if (!fs.existsSync(KEY_FILE)) fs.writeFileSync(KEY_FILE, randomBytes(32), { mode: 0o600, flag: 'wx' });
  try { fs.chmodSync(KEY_FILE, 0o600); } catch {}
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== 32) throw new Error('Local encryption key is invalid.');
  return key;
}
function encryptKubeconfig(plain) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') };
}
function decryptKubeconfig(blob) {
  const decipher = createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]).toString('utf8');
}
function readClusterDb() { try { return JSON.parse(fs.readFileSync(CLUSTER_DB, 'utf8')); } catch { return []; } }
function writeClusterDb(items) { fs.writeFileSync(CLUSTER_DB, JSON.stringify(items, null, 2), { mode: 0o600 }); try { fs.chmodSync(CLUSTER_DB, 0o600); } catch {} }
function publicCluster(c) { const { credentialFile, ...safe } = c; return { ...safe, credentialConfigured: !!credentialFile }; }
async function withKubeconfig(cluster, fn) {
  if (!cluster.credentialFile) throw new Error('No kubeconfig is configured for this cluster.');
  const encrypted = JSON.parse(fs.readFileSync(path.join(KUBECONFIG_DIR, cluster.credentialFile), 'utf8'));
  const plain = decryptKubeconfig(encrypted);
  const temp = path.join(os.tmpdir(), `lt-kube-${randomUUID()}.yaml`);
  fs.writeFileSync(temp, plain, { mode: 0o600, flag: 'wx' });
  try { return await fn(temp); } finally { try { fs.unlinkSync(temp); } catch {} }
}
async function kubectl(cluster, args, timeout=25000) {
  return withKubeconfig(cluster, async file => {
    const env = { ...process.env, HOME: process.env.HOME || os.homedir(), KUBECONFIG: file };
    const result = await execFileAsync(process.env.KUBECTL_PATH || 'kubectl', ['--kubeconfig', file, '--request-timeout=20s', ...args], { timeout, maxBuffer: 8 * 1024 * 1024, env, windowsHide: true });
    return result.stdout;
  });
}

const clusterList = [
  { id: 'aks-east-01', region: 'East', type: 'AKS', healthy: true },
  { id: 'aks-west-02', region: 'West', type: 'AKS', healthy: true },
  { id: 'aks-sc-01', region: 'SC', type: 'AKS', healthy: true },
  { id: 'aks-canary-01', region: 'Canary', type: 'AKS', healthy: true },
  { id: 'onprem-al-01', region: 'On-Prem AL', type: 'On-Prem', healthy: true },
  { id: 'onprem-ff-01', region: 'On-Prem FF', type: 'On-Prem', healthy: true },
  { id: 'onprem-da-01', region: 'On-Prem DA', type: 'On-Prem', healthy: true },
  { id: 'onprem-dc-01', region: 'On-Prem DC', type: 'On-Prem', healthy: true }
];
const demoWorkloads = new Map();
function seedWorkload(cluster, namespace, name) {
  const key = `${cluster}/${namespace}/${name}`;
  if (!demoWorkloads.has(key)) {
    const hash = [...name].reduce((a, c) => a + c.charCodeAt(0), 0);
    demoWorkloads.set(key, { cluster, namespace, name, kind: hash % 3 === 0 ? 'HPA' : hash % 3 === 1 ? 'Deployment' : 'Argo Rollout', current: 2 + hash % 5, hpaMin: 2, hpaMax: 10, ready: 2 + hash % 5 });
  }
  return demoWorkloads.get(key);
}
function send(res, status, data, type='application/json') {
  res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data, null, 2) : data);
}
function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error('CSV must include a header and at least one row.');
  const headers = lines.shift().split(',').map(x => x.trim().toLowerCase());
  const required = ['cluster', 'namespace', 'microservice', 'targetreplicas'];
  for (const h of required) if (!headers.includes(h)) throw new Error(`Missing required CSV column: ${h}`);
  return lines.filter(Boolean).map((line, i) => {
    const values = line.split(',').map(x => x.trim());
    const row = Object.fromEntries(headers.map((h, j) => [h, values[j] || '']));
    const target = Number(row.targetreplicas);
    if (!row.cluster || !row.namespace || !row.microservice || !Number.isInteger(target) || target < 1 || target > 10000) {
      throw new Error(`Invalid row ${i + 2}: provide cluster, namespace, microservice and targetReplicas (1–10000).`);
    }
    const original = seedWorkload(row.cluster, row.namespace, row.microservice);
    // Optional CSV HPA bounds: when blank/missing, use demo defaults. Keep original values separately for rollback.
    const minRaw = row.hpaminreplicas ?? row.hpamin ?? '';
    const maxRaw = row.hpamaxreplicas ?? row.hpamax ?? '';
    const plannedMin = minRaw === '' ? original.hpaMin : Number(minRaw);
    const plannedMax = maxRaw === '' ? Math.max(original.hpaMax, target) : Number(maxRaw);
    if (original.kind === 'HPA' && (!Number.isInteger(plannedMin) || plannedMin < 1 || plannedMin > 10000 || !Number.isInteger(plannedMax) || plannedMax < plannedMin || plannedMax > 10000 || target < plannedMin || target > plannedMax)) {
      throw new Error(`Invalid HPA bounds on CSV row ${i + 2}: min/max must be integers 1–10000 and targetReplicas must be within min/max.`);
    }
    return { cluster: row.cluster, namespace: row.namespace, microservice: row.microservice, kind: original.kind, current: original.current, hpaMin: plannedMin, hpaMax: plannedMax, target, ready: original.ready, status: 'Previewed', original: { current: original.current, hpaMin: original.hpaMin, hpaMax: original.hpaMax } };
  });
}
async function readBody(req, limit=2*1024*1024) {
  let chunks=[], size=0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new Error('Request body too large.'); chunks.push(chunk); }
  return Buffer.concat(chunks).toString('utf8');
}
const mime = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json', '.csv':'text/csv' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'allow':'GET,POST,DELETE,OPTIONS' }); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { status:'ok', demoMode:true, kubernetesConnectivity:true, message:'Scaling is simulated; registered-cluster connectivity tests and read-only inventory use kubectl.' });
    if (req.method === 'GET' && url.pathname === '/api/clusters') return send(res, 200, clusterList);
    if (req.method === 'GET' && url.pathname === '/api/k8s/clusters') return send(res, 200, readClusterDb().map(publicCluster));
    if (req.method === 'POST' && url.pathname === '/api/k8s/clusters') {
      const body = JSON.parse(await readBody(req, 2 * 1024 * 1024));
      const name = String(body.name || '').trim(), region = String(body.region || '').trim(), type = String(body.type || 'On-Prem');
      if (!name || name.length > 80 || !region || region.length > 80) return send(res, 400, { error: 'Cluster name and region are required (max 80 characters).' });
      if (!['AKS','On-Prem','Other'].includes(type)) return send(res, 400, { error: 'Type must be AKS, On-Prem or Other.' });
      if (typeof body.kubeconfigBase64 !== 'string' || body.kubeconfigBase64.length < 20 || body.kubeconfigBase64.length > 1024 * 1024) return send(res, 400, { error: 'Upload a kubeconfig file (maximum 750 KB).' });
      let kubeText; try { kubeText = Buffer.from(body.kubeconfigBase64, 'base64').toString('utf8'); } catch { return send(res, 400, { error: 'Invalid kubeconfig encoding.' }); }
      if (!kubeText.includes('apiVersion:') || !kubeText.includes('clusters:') || !kubeText.includes('contexts:')) return send(res, 400, { error: 'File does not look like a kubeconfig (expected apiVersion, clusters and contexts).' });
      const items = readClusterDb();
      if (items.some(c => c.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'A cluster with this name already exists.' });
      const id = randomUUID(), credentialFile = `${id}.enc`;
      fs.writeFileSync(path.join(KUBECONFIG_DIR, credentialFile), JSON.stringify(encryptKubeconfig(kubeText)), { mode: 0o600, flag: 'wx' });
      const cluster = { id, name, region, environment: String(body.environment || 'Unspecified').slice(0,80), type, createdAt: new Date().toISOString(), status: 'NOT_TESTED', credentialFile, context: String(body.context || '').slice(0,120) };
      items.push(cluster); writeClusterDb(items); return send(res, 201, publicCluster(cluster));
    }
    const k8sMatch = url.pathname.match(/^\/api\/k8s\/clusters\/([^/]+)(?:\/(test|inventory))?$/);
    if (k8sMatch) {
      const items = readClusterDb(), cluster = items.find(c => c.id === k8sMatch[1]);
      if (!cluster) return send(res, 404, { error: 'Registered cluster not found.' });
      if (req.method === 'DELETE' && !k8sMatch[2]) { try { fs.unlinkSync(path.join(KUBECONFIG_DIR, cluster.credentialFile)); } catch {} writeClusterDb(items.filter(c => c.id !== cluster.id)); return send(res, 200, { deleted: true }); }
      if (req.method === 'POST' && k8sMatch[2] === 'test') {
        try {
          const raw = await kubectl(cluster, ['get', 'nodes', '-o', 'json']);
          const parsed = JSON.parse(raw), nodes = (parsed.items || []).map(n => ({ name: n.metadata?.name, ready: (n.status?.conditions || []).some(c => c.type === 'Ready' && c.status === 'True'), version: n.status?.nodeInfo?.kubeletVersion }));
          cluster.status = 'CONNECTED'; cluster.lastCheckedAt = new Date().toISOString(); cluster.nodeCount = nodes.length; writeClusterDb(items);
          return send(res, 200, { status: 'CONNECTED', name: cluster.name, nodeCount: nodes.length, nodes });
        } catch (e) { cluster.status = 'ERROR'; cluster.lastCheckedAt = new Date().toISOString(); cluster.lastError = String(e.message || e).slice(0,300); writeClusterDb(items); return send(res, 502, { status: 'ERROR', error: cluster.lastError, hint: 'Check kubectl installation, network/VPN, kubeconfig context, certificate validity, Azure login/kubelogin (for AKS), and Kubernetes RBAC.' }); }
      }
      if (req.method === 'GET' && k8sMatch[2] === 'inventory') {
        try {
          const [hpaRaw, depRaw, rollRaw, podRaw] = await Promise.all([
            kubectl(cluster, ['get','hpa','-A','-o','json']),
            kubectl(cluster, ['get','deployments','-A','-o','json']),
            kubectl(cluster, ['get','rollouts.argoproj.io','-A','-o','json']).catch(() => '{"items":[]}'),
            kubectl(cluster, ['get','pods','-A','-o','json'])
          ]);
          const hp=(JSON.parse(hpaRaw).items||[]).map(x=>({namespace:x.metadata.namespace,name:x.metadata.name,targetRef:x.spec.scaleTargetRef?.name,targetKind:x.spec.scaleTargetRef?.kind,minReplicas:x.spec.minReplicas ?? 1,maxReplicas:x.spec.maxReplicas,currentReplicas:x.status.currentReplicas ?? 0,desiredReplicas:x.status.desiredReplicas ?? 0}));
          const dp=(JSON.parse(depRaw).items||[]).map(x=>({namespace:x.metadata.namespace,name:x.metadata.name,replicas:x.spec.replicas??1,readyReplicas:x.status.readyReplicas??0}));
          const ro=(JSON.parse(rollRaw).items||[]).map(x=>({namespace:x.metadata.namespace,name:x.metadata.name,replicas:x.spec.replicas??1,readyReplicas:x.status.readyReplicas??0}));
          const pods=(JSON.parse(podRaw).items||[]).map(x=>{
            const statuses=x.status?.containerStatuses||[], initStatuses=x.status?.initContainerStatuses||[];
            const all=[...statuses,...initStatuses], ready=statuses.filter(c=>c.ready).length;
            const waiting=all.flatMap(c=>[c.state?.waiting?.reason,c.state?.terminated?.reason]).filter(Boolean);
            const restarts=all.reduce((n,c)=>n+(c.restartCount||0),0);
            return {namespace:x.metadata?.namespace,name:x.metadata?.name,phase:x.status?.phase||'Unknown',readyContainers:`${ready}/${(x.spec?.containers||[]).length}`,restarts,node:x.spec?.nodeName||'',podIP:x.status?.podIP||'',reason:x.status?.reason||waiting[0]||'',owner:x.metadata?.ownerReferences?.[0]?.kind||'',createdAt:x.metadata?.creationTimestamp||'',conditions:(x.status?.conditions||[]).filter(c=>c.status!=='True').map(c=>({type:c.type,reason:c.reason,message:c.message})),containerStatuses:statuses.map(c=>({name:c.name,ready:c.ready,restartCount:c.restartCount||0,state:c.state||{}}))};
          });
          const podSummary={total:pods.length,running:pods.filter(p=>p.phase==='Running').length,pending:pods.filter(p=>p.phase==='Pending').length,failed:pods.filter(p=>p.phase==='Failed').length,succeeded:pods.filter(p=>p.phase==='Succeeded').length,unknown:pods.filter(p=>p.phase==='Unknown').length,notReady:pods.filter(p=>p.phase==='Running' && p.readyContainers.split('/')[0]!==p.readyContainers.split('/')[1]).length};
          return send(res, 200, { cluster: cluster.name, fetchedAt: new Date().toISOString(), hpas: hp, deployments: dp, argoRollouts: ro, podSummary, pods });
        } catch (e) { return send(res, 502, { error: String(e.message || e).slice(0,300), hint: 'Verify RBAC permissions for get/list on pods, horizontalpodautoscalers, deployments and rollouts.argoproj.io.' }); }
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions') return send(res, 200, [...sessions.values()].map(s => ({ id:s.id, name:s.name, status:s.status, count:s.rows.length, createdAt:s.createdAt })));
    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      const csv = await readBody(req);
      const rows = parseCsv(csv);
      const session = { id: randomUUID(), name: `LT-${new Date().toISOString().slice(0,10)}-${String(sessions.size+1).padStart(3,'0')}`, status:'PREVIEW', createdAt:new Date().toISOString(), rows };
      sessions.set(session.id, session); return send(res, 201, session);
    }
    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(apply|rollback))?$/);
    if (match) {
      const session = sessions.get(match[1]);
      if (!session) return send(res, 404, { error:'Session not found.' });
      if (req.method === 'GET' && !match[2]) return send(res, 200, session);
      if (req.method === 'POST' && match[2] === 'apply') {
        if (!['PREVIEW','PARTIAL'].includes(session.status)) return send(res, 409, { error:`Cannot apply session in status ${session.status}` });
        let payload = {};
        const body = await readBody(req);
        if (body.trim()) { try { payload = JSON.parse(body); } catch { return send(res, 400, { error:'Apply body must be valid JSON.' }); } }
        const edits = new Map((Array.isArray(payload.rows) ? payload.rows : []).map(r => [String(r.index), r]));
        for (let i=0; i<session.rows.length; i++) {
          const row = session.rows[i];
          if (row.kind !== 'HPA') continue;
          const edit = edits.get(String(i)) || row;
          const min = Number(edit.hpaMin), max = Number(edit.hpaMax);
          if (!Number.isInteger(min) || min < 1 || min > 10000 || !Number.isInteger(max) || max < min || max > 10000) {
            return send(res, 400, { error:`Invalid HPA min/max for ${row.microservice}. Min must be 1 or more and max must be at least min (up to 10000).` });
          }
          if (row.target < min || row.target > max) return send(res, 400, { error:`Target replicas for ${row.microservice} must be between HPA min (${min}) and max (${max}).` });
        }
        session.rows.forEach((row, index) => {
          if (row.kind === 'HPA') {
            const edit = edits.get(String(index)) || row;
            row.hpaMin = Number(edit.hpaMin); row.hpaMax = Number(edit.hpaMax);
          }
          row.status='Applied (mock)'; row.ready=row.target;
          const w=seedWorkload(row.cluster,row.namespace,row.microservice); w.current=row.target; w.ready=row.target;
          if (w.kind==='HPA') { w.hpaMin=row.hpaMin; w.hpaMax=row.hpaMax; }
        });
        session.status='APPLIED'; return send(res, 200, session);
      }
      if (req.method === 'POST' && match[2] === 'rollback') {
        if (!['APPLIED','PARTIAL'].includes(session.status)) return send(res, 409, { error:`Cannot rollback session in status ${session.status}` });
        session.rows.forEach(row => { row.status='Rolled back (mock)'; row.current=row.original.current; row.target=row.original.current; row.ready=row.original.current; row.hpaMin=row.original.hpaMin; row.hpaMax=row.original.hpaMax; const w=seedWorkload(row.cluster,row.namespace,row.microservice); w.current=row.original.current; w.ready=row.original.current; w.hpaMin=row.original.hpaMin; w.hpaMax=row.original.hpaMax; });
        session.status='ROLLED_BACK'; return send(res, 200, session);
      }
    }
    if (req.method === 'GET') {
      const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.replace(/^\//,''));
      const file = path.resolve(ROOT, 'public', relative);
      if (!file.startsWith(path.resolve(ROOT, 'public') + path.sep)) return send(res, 403, { error:'Forbidden' });
      fs.readFile(file, (err, data) => { if (err) return send(res, 404, { error:'Not found' }); res.writeHead(200, { 'content-type':mime[path.extname(file)] || 'application/octet-stream' }); res.end(data); });
      return;
    }
    send(res, 404, { error:'Not found' });
  } catch (error) { send(res, 400, { error: error.message || 'Bad request' }); }
});
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => console.log(`Load Test Scaling running at http://${HOST}:${PORT}\nDemo mode remains available. Registered kubeconfigs are encrypted at rest; real cluster operations require kubectl and explicit connection tests.`));
