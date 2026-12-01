const $ = id => document.getElementById(id);
let csvText = '', session = null;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function fmtTime(value){ return value ? new Date(value).toLocaleString() : '—'; }
function setMessage(text, kind='neutral'){ $('message').className=`message ${kind}`; $('message').textContent=text; }
function updateCounts(){ $('activeSessions').textContent=session?1:0; $('lastUpdated').textContent=session?'Updated '+new Date().toLocaleTimeString():'Waiting for action'; }
function renderPreview(rows){ $('csvPreview').innerHTML=rows.slice(0,5).map(r=>`<tr><td>${esc(r.cluster)}</td><td>${esc(r.namespace)}</td><td>${esc(r.microservice)}</td><td>${esc(r.targetReplicas)}</td><td>${esc(r.hpaMinReplicas||'—')}</td><td>${esc(r.hpaMaxReplicas||'—')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No CSV rows</td></tr>'; }
function hpaCell(r, index, field){
 if(r.kind!=='HPA') return '—';
 const value = field==='min' ? r.hpaMin : r.hpaMax;
 return `<input class="hpa-edit" type="number" min="1" max="10000" step="1" aria-label="HPA ${field} replicas for ${esc(r.microservice)}" data-row="${index}" data-field="${field}" value="${value}" ${session.status==='PREVIEW'?'':'disabled'}>`;
}
function validateHpas(){
 if(!session) return true;
 const errors=[];
 session.rows.forEach(r=>{
  if(r.kind!=='HPA') return;
  if(!Number.isInteger(Number(r.hpaMin)) || Number(r.hpaMin)<1 || Number(r.hpaMin)>10000) errors.push(`${r.microservice}: min must be 1–10000`);
  if(!Number.isInteger(Number(r.hpaMax)) || Number(r.hpaMax)<Number(r.hpaMin) || Number(r.hpaMax)>10000) errors.push(`${r.microservice}: max must be ≥ min and ≤ 10000`);
  if(Number(r.target)<Number(r.hpaMin) || Number(r.target)>Number(r.hpaMax)) errors.push(`${r.microservice}: target must be within min/max`);
 });
 $('hpaValidation').textContent=errors.length?errors.join(' · '):'HPA values valid. Target replicas must be within the selected min/max range.';
 $('hpaValidation').className=errors.length?'hpa-validation invalid':'hpa-validation';
 $('applyBtn').disabled=session.status!=='PREVIEW' || errors.length>0;
 return errors.length===0;
}
function renderRows(){
 if(!session){$('rows').innerHTML='<tr><td colspan="10" class="empty">Create a session to see workload preview.</td></tr>'; $('rowCount').textContent='No workloads loaded'; $('hpaValidation').textContent='HPA min/max can be edited after preview.'; return;}
 $('rows').innerHTML=session.rows.map((r,i)=>`<tr><td><span class="region">${esc(r.cluster)}</span></td><td>${esc(r.namespace)}</td><td><b>${esc(r.microservice)}</b></td><td>${esc(r.kind)}</td><td>${r.current}</td><td>${hpaCell(r,i,'min')}</td><td>${hpaCell(r,i,'max')}</td><td><b>${r.target}</b></td><td>${r.ready} / ${r.target}</td><td class="status-ok">● ${esc(r.status)}</td></tr>`).join('');
 $('rowCount').textContent=`Total services: ${session.rows.length} · Clusters: ${new Set(session.rows.map(r=>r.cluster)).size}`;
 $('sessionId').textContent=session.id.slice(0,13)+'…'; $('createdAt').textContent=fmtTime(session.createdAt); $('sessionStatus').innerHTML=`<span class="tag">${esc(session.status)}</span>`;
 $('rollbackBtn').disabled=session.status!=='APPLIED'; $('rollbackBig').disabled=session.status!=='APPLIED';
 validateHpas();
}
async function post(url, body, type='application/json'){const response=await fetch(url,{method:'POST',headers:{'Content-Type':type},body});const data=await response.json();if(!response.ok)throw new Error(data.error||'Request failed');return data;}
$('csvFile').addEventListener('change', async e=>{const file=e.target.files[0];if(!file)return;csvText=await file.text();$('fileLine').innerHTML=`✓ ${esc(file.name)} (${Math.round(file.size/1024)||1} KB) · <a href="/sample-loadtest.csv" download>Sample CSV</a>`;try{const lines=csvText.trim().split(/\r?\n/);const headers=lines[0].split(',').map(x=>x.trim().toLowerCase());const idx=['cluster','namespace','microservice','targetreplicas','hpaminreplicas','hpamaxreplicas'].map(x=>headers.indexOf(x));const rows=lines.slice(1).filter(Boolean).map(l=>{const v=l.split(',');return {cluster:v[idx[0]],namespace:v[idx[1]],microservice:v[idx[2]],targetReplicas:v[idx[3]],hpaMinReplicas:idx[4]>=0?v[idx[4]]:'',hpaMaxReplicas:idx[5]>=0?v[idx[5]]:''}});renderPreview(rows);}catch{setMessage('Could not preview this CSV. Check its header row.','warning');}});
const drop=$('csvFile').parentElement;drop.addEventListener('dragover',e=>{e.preventDefault();drop.style.background='#eaf3ff'});drop.addEventListener('dragleave',()=>drop.style.background='');drop.addEventListener('drop',e=>{e.preventDefault();drop.style.background='';const f=e.dataTransfer.files[0];if(f){const transfer=new DataTransfer();transfer.items.add(f);$('csvFile').files=transfer.files;$('csvFile').dispatchEvent(new Event('change'));}});
$('previewBtn').addEventListener('click',async()=>{if(!csvText){setMessage('Please choose a CSV file first.','warning');return;}try{session=await post('/api/sessions',csvText,'text/csv');session.name=$('sessionName').value;renderRows();setMessage('Preview created. Original workload and HPA min/max values are captured. Edit HPA bounds before applying.','success');updateCounts();}catch(e){setMessage(e.message,'warning');}});
$('rows').addEventListener('change',e=>{
 const input=e.target.closest('.hpa-edit'); if(!input||!session)return;
 const index=Number(input.dataset.row), field=input.dataset.field;
 if(!session.rows[index]||!['min','max'].includes(field))return;
 session.rows[index][field==='min'?'hpaMin':'hpaMax']=input.value===''?'':Number(input.value);
 validateHpas();
});
$('applyBtn').addEventListener('click',async()=>{if(!session)return;if(!validateHpas()){setMessage('Please correct the HPA min/max values and ensure target replicas are within that range.','warning');return;}try{const rows=session.rows.map((r,index)=>({index,hpaMin:r.hpaMin,hpaMax:r.hpaMax}));session=await post(`/api/sessions/${session.id}/apply`,JSON.stringify({rows}));renderRows();setMessage('Demo scaling applied. HPA min/max were set to your selected values; no real cluster was contacted.','success');updateCounts();}catch(e){setMessage(e.message,'warning');}});
async function rollback(){if(!session)return;try{session=await post(`/api/sessions/${session.id}/rollback`,'{}');renderRows();setMessage('Rollback complete. Original replica counts and original HPA min/max values were restored.','success');updateCounts();}catch(e){setMessage(e.message,'warning');}}
$('rollbackBtn').addEventListener('click',rollback);$('rollbackBig').addEventListener('click',rollback);
$('resetBtn').addEventListener('click',()=>{session=null;renderRows();$('sessionId').textContent='—';$('createdAt').textContent='—';$('sessionStatus').innerHTML='<span class="tag">Not started</span>';setMessage('View reset. No real cluster changes were made.','neutral');updateCounts();});
fetch('/api/clusters').then(r=>r.json()).then(data=>$('clusterCount').textContent=data.length).catch(()=>setMessage('API unavailable. Start the local server using the README instructions.','warning'));

// Multi-cluster kubeconfig registry. The file is sent once over localhost and is never retained in browser state.
const clusterEsc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function loadRegisteredClusters(){
 try{const list=await fetch('/api/k8s/clusters').then(r=>r.json());
  $('registeredClusters').innerHTML=list.length?list.map(c=>`<tr><td><b>${clusterEsc(c.name)}</b></td><td>${clusterEsc(c.region)}</td><td>${clusterEsc(c.type)}</td><td>${clusterEsc(c.environment)}</td><td>${c.credentialConfigured?'Encrypted on server':'Missing'}</td><td class="cluster-status ${c.status==='CONNECTED'?'ok':c.status==='ERROR'?'bad':''}">${clusterEsc(c.status||'NOT_TESTED')}${c.nodeCount!==undefined?` · ${c.nodeCount} nodes`:''}</td><td><button class="cluster-action" data-cluster-test="${clusterEsc(c.id)}">Test</button><button class="cluster-action" data-cluster-inventory="${clusterEsc(c.id)}">Read inventory</button><button class="cluster-action danger" data-cluster-delete="${clusterEsc(c.id)}">Remove</button></td></tr>`).join(''):'<tr><td colspan="7" class="empty">No real clusters registered yet.</td></tr>';
 }catch(e){$('registeredClusters').innerHTML=`<tr><td colspan="7">Could not load cluster registry: ${clusterEsc(e.message)}</td></tr>`;}
}
$('clusterForm').addEventListener('submit',async e=>{
 e.preventDefault();const file=$('kubeconfigFile').files[0];if(!file){alert('Choose a kubeconfig file.');return;}if(file.size>750*1024){alert('Kubeconfig must be smaller than 750 KB.');return;}
 const reader=new FileReader();reader.onload=async()=>{try{const base64=String(reader.result).split(',')[1];const response=await fetch('/api/k8s/clusters',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:$('clusterName').value,region:$('clusterRegion').value,type:$('clusterType').value,environment:$('clusterEnv').value,kubeconfigBase64:base64})});const data=await response.json();if(!response.ok)throw new Error(data.error||'Registration failed');$('clusterForm').reset();await loadRegisteredClusters();setMessage(`Cluster ${data.name} registered. Run Test to verify network and credentials.`, 'success');}catch(err){setMessage(err.message,'warning');}};reader.readAsDataURL(file);
});
$('registeredClusters').addEventListener('click',async e=>{
 const test=e.target.closest('[data-cluster-test]'), inv=e.target.closest('[data-cluster-inventory]'), del=e.target.closest('[data-cluster-delete]');if(!test&&!inv&&!del)return;
 const id=(test||inv||del).dataset.clusterTest||(test||inv||del).dataset.clusterInventory||(test||inv||del).dataset.clusterDelete;
 try{if(test){const r=await fetch(`/api/k8s/clusters/${id}/test`,{method:'POST'}),d=await r.json();if(!r.ok)throw new Error(d.error||'Connection test failed');setMessage(`Connected to ${d.name}: ${d.nodeCount} node(s).`, 'success');await loadRegisteredClusters();}
 else if(inv){const r=await fetch(`/api/k8s/clusters/${id}/inventory`),d=await r.json();if(!r.ok)throw new Error(d.error||'Inventory request failed');$('clusterInventory').hidden=false;$('clusterInventory').textContent=JSON.stringify(d,null,2);const ps=d.podSummary||{total:0,running:0,pending:0,failed:0,succeeded:0,unknown:0,notReady:0};$('podStatusPanel').hidden=false;$('podStatusMeta').textContent=`${ps.total} pods · snapshot ${new Date(d.fetchedAt).toLocaleString()}`;$('podSummary').innerHTML=[['Total',ps.total],['Running',ps.running],['Pending',ps.pending],['Failed',ps.failed],['Not ready',ps.notReady],['Succeeded',ps.succeeded]].map(([k,v])=>`<div class="pod-metric"><small>${clusterEsc(k)}</small><b>${Number(v)||0}</b></div>`).join('');$('podRows').innerHTML=(d.pods||[]).map(p=>`<tr><td>${clusterEsc(p.namespace)}</td><td><b>${clusterEsc(p.name)}</b></td><td><span class="pod-phase ${clusterEsc(String(p.phase).toLowerCase())}">${clusterEsc(p.phase)}</span></td><td>${clusterEsc(p.readyContainers)}</td><td>${Number(p.restarts)||0}</td><td>${clusterEsc(p.node||'—')}</td><td>${clusterEsc(p.podIP||'—')}</td><td>${clusterEsc(p.reason||'—')}</td></tr>`).join('')||'<tr><td colspan="8" class="empty">No pods found in this cluster.</td></tr>';setMessage(`Read inventory for ${d.cluster}: ${d.hpas.length} HPA(s), ${d.deployments.length} Deployment(s), ${d.argoRollouts.length} Argo Rollout(s), ${ps.total} pod(s).`, 'success');}
 else if(confirm('Remove this cluster and its encrypted kubeconfig from this local app?')){const r=await fetch(`/api/k8s/clusters/${id}`,{method:'DELETE'}),d=await r.json();if(!r.ok)throw new Error(d.error||'Remove failed');await loadRegisteredClusters();$('clusterInventory').hidden=true;$('podStatusPanel').hidden=true;setMessage('Cluster and stored credential removed.','success');}}
 catch(err){setMessage(err.message,'warning');await loadRegisteredClusters();}
});
loadRegisteredClusters();
