const initialData = JSON.parse(document.getElementById('initial-data').textContent);
let state={channels:[],modelMap:{}};let selectedType='all';let activeJob=null;let lastConfigMtime=null;const $=id=>document.getElementById(id);const lines=v=>v.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]))}
function message(text,error=false){$('notice').textContent=(error?'× ':'✓ ')+text;$('notice').className=error?'feedback error':'feedback success';if(error&&channelDraft){$('references').textContent=text}}
async function api(url,options={}){
  const r=await fetch(url,{headers:{'Content-Type':'application/json'},...options});const d=await r.json();if(!r.ok){const e=new Error(d.error||r.statusText);e.data=d;throw e}return d
}
async function loadConfig(silent=false,initial=null){try{const next=await (initial??api('/admin/api/config'));if(document.querySelector('dialog[open]'))return;state=next;lastConfigMtime=next.configMtime;render();if(!silent)message(next.configError?`配置错误：${next.configError}`:'配置已同步',!!next.configError)}catch(e){message(`加载失败：${e.message}`,true)}}
function render(){const channels=state.channels||[];$('channelCount').textContent=channels.length;$('activeCount').textContent=channels.filter(c=>c.weight>=0).length;$('disabledCount').textContent=channels.filter(c=>c.weight<0).length;$('modelCount').textContent=new Set(channels.flatMap(c=>(c.model||[]).concat(c.models||[]))).size;$('mappingCount').textContent=Object.keys(state.modelMap||{}).length;renderTabs();renderRows()}
function renderTabs(){const counts=state.channels.reduce((r,c)=>(r[c.type]=(r[c.type]||0)+1,r),{});const types=Object.keys(counts).sort();$('typeTabs').innerHTML=`<button class="tab ${selectedType==='all'?'active':''}" onclick="selectType('all')">全部 ${state.channels.length}</button>`+types.map(t=>`<button class="tab ${selectedType===t?'active':''}" onclick="selectType('${esc(t)}')">${esc(t)} ${counts[t]}</button>`).join('')}
function selectType(type){selectedType=type;renderTabs();renderRows()}
function visible(){const q=$('search').value.trim().toLowerCase(),status=$('statusFilter').value,sort=$('sortBy').value;const rows=state.channels.map((c,index)=>({...c,index})).filter(c=>(selectedType==='all'||c.type===selectedType)&&(status==='all'||(status==='active'?c.weight>=0:c.weight<0))&&(!q||[c.name,c.type,c.baseUrl,c.remark,...(c.model||[]),...(c.models||[])].join(' ').toLowerCase().includes(q)));const cmp={'weight-desc':(a,b)=>b.weight-a.weight||a.name.localeCompare(b.name),'weight-asc':(a,b)=>a.weight-b.weight||a.name.localeCompare(b.name),'models-desc':(a,b)=>(b.models||[]).length-(a.models||[]).length||b.weight-a.weight,'name-asc':(a,b)=>a.name.localeCompare(b.name,'zh-CN'),'type-asc':(a,b)=>a.type.localeCompare(b.type)||b.weight-a.weight};return rows.sort(cmp[sort])}
function renderRows(){const rows=visible();$('rows').innerHTML=rows.map(c=>{const models=[...new Set([...(c.model||[]),...(c.models||[])])],preview=models.slice(0,4).join(' · '),extra=models.length>4?` · +${models.length-4}`:'';return `<tr><td><div class="name">${esc(c.name)}</div><div class="url" title="${esc(c.baseUrl)}">${esc(c.baseUrl)}</div></td><td><span class="pill ${esc(c.type)}">${esc(c.type)}</span></td><td><span class="pill ${c.weight>=0?'ok':'fail'}">${c.weight>=0?'正常':'异常'}</span></td><td>${c.weight}</td><td class="model-cell"><span class="model-count">${models.length}</span>${esc(preview||'暂无模型')}${esc(extra)}</td><td><div class="actions"><button onclick="openEdit(${c.index})">配置</button><button onclick="copyChannel(${c.index},this)">复制</button><button onclick="toggleChannel(${c.index},this)" aria-label="${c.weight<0?'启用':'关闭'}渠道 ${esc(c.name)}">${c.weight<0?'启用':'关闭'}</button></div></td></tr>`}).join('')||'<tr><td colspan="6" class="empty">没有匹配的渠道</td></tr>'}
  function openNewChannel(){clearChannelImport();$('channelForm').reset();$('channelIndex').value='';$('formTitle').textContent='新建渠道';$('weight').value=0;$('interval').value=0;$('timeout').value=20;$('mappingButton').disabled=true;$('modelPanel').hidden=false;startChannelDraft(null);configureChannelProxy({},true);$('channelDialog').showModal()}
async function copyChannel(index,button){
  if(button)button.disabled=true;
  try{
    const data=await api(`/admin/api/channels/${index}/copy`,{method:'POST',body:JSON.stringify({expected_revision:state.channels[index].revision})});
    if(document.querySelector('dialog[open]'))return;
    openEdit(index,data.channel);
    const draft=channelDraft;
    draft.copyFrom=data.copy_from;draft.revision=data.copy_revision;draft.localMap=data.channel.model_map||{};
    draft.records=new Map(data.models.map(record=>[record.id,{...record,baseMetadata:record.inherited_metadata||record.metadata||{}}]));
    draft.metadataReady=Promise.resolve();
    $('channelIndex').value='';$('name').value=data.channel.name;$('formTitle').textContent='复制渠道 · 未保存';$('mappingButton').disabled=true;
    renderModels();stageHint('副本尚未创建；保留源渠道的模型、映射、密钥、代理和请求头，修改后保存才创建');
  }catch(error){message(error.message,true)}finally{if(button)button.disabled=false}
}
function proxyText(info){return info?.configured?esc(info.display):'未配置（继承全局）'}
 function openEdit(index,c=state.channels[index]){clearChannelImport();$('channelIndex').value=index;$('formTitle').textContent=`配置 · ${c.name}`;['name','type','baseUrl','weight','interval','timeout','proxy'].forEach(k=>$(k).value=c[k]??'');$('apiKey').value='';$('model').value=(c.model||[]).join('\n');$('models').value=(c.models||[]).join('\n');$('default').checked=!!c.default;$('mappingButton').disabled=false;$('modelPanel').hidden=false;startChannelDraft(index,c);configureChannelProxy(c);$('channelDialog').showModal()}
function openProxy(){$('globalProxy').value='';$('proxyState').innerHTML=state.proxyInfo?.configured?`当前全局代理：<b>${state.proxyInfo.display}</b><br>完整地址已隐藏；输入新值可覆盖。`:'当前全局代理：<b>直连</b>';$('proxyDialog').showModal()}
 function closeDialog(){$('channelDialog').close()}function openMapping(){const i=$('channelIndex').value;if(i!=='')location.href=`/admin/mappings?channel=${i}`}
  async function saveChannel(e){
    e.preventDefault();const draft=channelDraft;if(!draft||draft.saving||draft.completing)return;
    const i=$('channelIndex').value;syncModelFields();
    const body={name:$('name').value,type:$('type').value,baseUrl:$('baseUrl').value,apiKey:$('apiKey').value,weight:Number($('weight').value),interval:Number($('interval').value),timeout:Number($('timeout').value),model:lines($('model').value),models:lines($('models').value),default:$('default').checked,expected_revision:draft.revision,model_metadata_overrides:{...draft.overrides},model_metadata_override_sources:draft.sources};
    Object.assign(body,channelProxyPatch());
    if(draft.copyFrom!==undefined){body.copy_from=draft.copyFrom;body.copy_revision=draft.revision;delete body.expected_revision}
    const active=new Set([...draft.manual,...draft.discovered]),seen=new Set(),kept=[];
    for(const snapshot of [...draft.imports].reverse()){
      const models=[...new Set((snapshot.models||[]).filter(id=>active.has(id)&&!seen.has(id)))];
      if(models.length){models.forEach(id=>seen.add(id));kept.unshift({...snapshot,models})}
    }
    body.model_imports=kept;draft.saving=true;const save=document.querySelector('#channelForm button[type="submit"]');save.disabled=true;
    try{await api(i===''?'/admin/api/channels':`/admin/api/channels/${i}`,{method:i===''?'POST':'PUT',body:JSON.stringify(body)});if(channelDraft===draft){closeDialog();await loadConfig();message('配置已写入 JSON 并生效')}}
    catch(error){if(channelDraft===draft)stageHint(error.message);message(error.message,true)}
    finally{draft.saving=false;if(channelDraft===draft)save.disabled=false}
  }
async function saveProxy(e){e.preventDefault();try{const value=$('globalProxy').value.trim();await api('/admin/api/config',{method:'PUT',body:JSON.stringify(value?{proxy:value}:{})});$('proxyDialog').close();await loadConfig();message(value?'全局代理已保存并生效':'全局代理保持不变')}catch(e){message(e.message,true)}}
async function clearProxy(){try{await api('/admin/api/config',{method:'PUT',body:JSON.stringify({proxy:''})});$('proxyDialog').close();await loadConfig();message('全局代理已清除')}catch(e){message(e.message,true)}}
  async function deleteChannel(){const i=$('channelIndex').value;if(i===''||!confirm('删除这个渠道？'))return;try{await api(`/admin/api/channels/${i}`,{method:'DELETE',body:JSON.stringify({expected_revision:channelDraft?.revision})});closeDialog();await loadConfig();message('渠道已删除')}catch(e){message(e.message,true)}}
async function startRefresh(indices=null){if(activeJob)return;try{const data=await api('/admin/api/model-refresh-jobs',{method:'POST',body:JSON.stringify(indices?{indices}:{})});activeJob=data.id;$('updateAll').disabled=true;$('progress').classList.add('show');pollJob()}catch(e){message(e.message,true)}}
async function pollJob(){if(!activeJob)return;try{const job=await api(`/admin/api/model-refresh-jobs/${activeJob}`);$('progressFill').style.width=`${job.total?Math.round(job.done/job.total*100):100}%`;$('progressText').textContent=`${job.done}/${job.total} · 成功 ${job.success} · 失败 ${job.failed}`;if(job.status==='completed'){activeJob=null;$('updateAll').disabled=false;await loadConfig(true);message(`模型更新完成：成功 ${job.success}，失败 ${job.failed}`,job.failed>0);setTimeout(()=>$('progress').classList.remove('show'),2000);return}setTimeout(pollJob,500)}catch(e){activeJob=null;$('updateAll').disabled=false;message(e.message,true)}}
 $('channelForm').addEventListener('submit',saveChannel);$('proxyForm').addEventListener('submit',saveProxy);$('search').addEventListener('input',renderRows);$('statusFilter').addEventListener('change',renderRows);$('sortBy').addEventListener('change',renderRows);$('modelSearch').addEventListener('input',renderModels);$('fetchModels').addEventListener('click',openModelPicker);$('addModel').addEventListener('click',addCustom);$('removeSelected').addEventListener('click',removeSelectedModels);$('channelDialog').addEventListener('close',clearChannelImport);loadConfig(false,initialData);setInterval(()=>{if(!document.querySelector('dialog[open]')&&!activeJob)loadConfig(true)},3000);
const importButton=document.createElement('button');importButton.textContent='粘贴解析 / CCS 导入';importButton.onclick=()=>{$('importNotice').textContent='粘贴内容后点击解析，可检查 URL、API Key 并选择协议，保存后才写入配置';$('importDialog').showModal()};document.querySelector('.controls').insertBefore(importButton,$('updateAll'));
  let channelDraft=null,channelOpenVersion=0;
 function currentModelIds(){return [...new Set(lines($('model').value).concat(lines($('models').value)))]}
 function syncModelFields(){if(!channelDraft)return;$('model').value=[...channelDraft.manual].join('\n');$('models').value=[...channelDraft.discovered].join('\n')}
    function modelReferences(id){const values=[];const local=channelDraft?.localMap||state.channels[channelDraft?.index]?.model_map||{};for(const [alias,targets] of Object.entries(local)){const list=Array.isArray(targets)?targets:[targets];if(list.some(value=>value===id))values.push(alias)}const global=state.modelMap||{};for(const [alias,targets] of Object.entries(global)){if(Object.prototype.hasOwnProperty.call(local,alias))continue;const list=Array.isArray(targets)?targets:[targets];if(list.some(value=>ModelUI.matchesTarget(String(value),id,state.mapping_family_matching)))values.push(alias)}return [...new Set(values)]}
  function modelRecords(){
    const ids=[...new Set([...channelDraft.manual,...channelDraft.discovered])];
    return ids.map(id=>{
      const existing=channelDraft.records.get(id)||{},reset=channelDraft.resets.has(id);
      const override=reset?{}:(Object.hasOwn(channelDraft.overrides,id)?channelDraft.overrides[id]:(existing.override||{}));
      const base=existing.baseMetadata||existing.metadata||{},sources={...(existing.inherited_metadata_sources||existing.metadata_sources)};
      for(const key of Object.keys(override))sources[key]=channelDraft.sources[id]?.[key]||'manual';
      return {...existing,id,metadata:{...base,...override},metadata_sources:sources,candidates:channelDraft.candidates.get(id)?.items,completion:channelDraft.completion.get(id),override,kind:'model',removable:!modelReferences(id).length,origins:[{channel:channelDraft.index,name:$('name').value||'当前渠道',type:$('type').value,manual:channelDraft.manual.has(id),discovered:channelDraft.discovered.has(id)}]};
    });
  }
   function renderModels(){if(!channelDraft)return;channelDraft.expanded??=new Set();ModelUI.renderList($('modelList'),{records:modelRecords(),search:$('modelSearch').value,selected:channelDraft.selected,expanded:channelDraft.expanded,editScope:'仅修改当前渠道模型 · 保存渠道后生效',onToggle:updateModelSelection,onParameterChange:(record,patch)=>{
    const current={...(channelDraft.overrides[record.id]||{})};for(const [key,value] of Object.entries(patch)){if(value===undefined)delete current[key];else current[key]=value;}
    channelDraft.sources[record.id]={...channelDraft.sources[record.id]};
    for(const [key,value] of Object.entries(patch)){
      if(value===undefined){delete channelDraft.sources[record.id][key];record.metadata_sources[key]=record.inherited_metadata_sources?.[key]||'upstream'}
      else{channelDraft.sources[record.id][key]='manual';record.metadata_sources[key]='manual'}
    }
    channelDraft.overrides[record.id]=current;channelDraft.resets.delete(record.id);stageHint();
   },onAuto:record=>completeMissingMetadata(record.id),autoDisabled:!!channelDraft.completing,busyIds:channelDraft.parameterBusy,
    onResolve:resolveCandidate,onRemove:record=>removeModel(record),canRemove:()=>true});updateModelSelection()}
  function visibleModelIds(){const query=$('modelSearch').value.toLocaleLowerCase();return [...new Set([...channelDraft.manual,...channelDraft.discovered])].filter(id=>id.toLocaleLowerCase().includes(query))}
  function updateModelSelection(){
    if(!channelDraft)return;
    const visible=visibleModelIds(),selected=visible.filter(id=>channelDraft.selected.has(id)).length;
    $('removeSelected').disabled=!channelDraft.selected.size;
    $('selectAllModels').disabled=!visible.length||selected===visible.length;
    $('clearModelSelection').disabled=!selected;
    $('modelSelectionCount').textContent='已选 '+channelDraft.selected.size+' · 当前结果 '+selected+'/'+visible.length;
  }
  function selectVisibleModels(selected){if(!channelDraft)return;for(const id of visibleModelIds()){if(selected)channelDraft.selected.add(id);else channelDraft.selected.delete(id)}renderModels()}
  function stageHint(text='● 有未保存修改 · 保存渠道后生效'){ $('modelStage').textContent=text;if(channelDraft)channelDraft.dirty=true;document.querySelector('#channelForm .dialog-actions').classList.add('has-draft') }
    function loadMetadata(index,version){if(index===null)return Promise.resolve();return api('/admin/api/model-metadata?role=source&channel='+encodeURIComponent(index),{}).then(data=>{if(!channelDraft||channelDraft.index!==index||channelOpenVersion!==version)return;if(data.revision!==channelDraft.revision)throw new Error('渠道配置已变化，请关闭后重新读取');for(const record of data.models||[])if(record?.id&&!channelDraft.records.has(record.id))channelDraft.records.set(record.id,{...record,baseMetadata:{...(record.inherited_metadata||record.metadata||{})}});renderModels()}).catch(error=>{if(channelDraft?.index===index&&channelOpenVersion===version)stageHint('参数读取失败：'+error.message)})}
    function startChannelDraft(index,c=index===null?{}:state.channels[index]||{}){channelDraft={index,revision:c.revision,manual:new Set(c.model||[]),discovered:new Set(c.models||[]),records:new Map(),selected:new Set(),overrides:Object.assign(Object.create(null),JSON.parse(JSON.stringify(c.model_metadata_overrides||{}))),sources:JSON.parse(JSON.stringify(c.model_metadata_override_sources||{})),candidates:new Map(),completion:new Map(),resets:new Set(),imports:[],version:++channelOpenVersion};syncModelFields();renderModels();channelDraft.metadataReady=loadMetadata(index,channelDraft.version)}
   function clearChannelDraft(){++channelOpenVersion;channelDraft?.controller?.abort();channelDraft=null;$('modelList').replaceChildren();$('references').textContent='';$('modelSearch').value='';$('modelStage').textContent='保存渠道后生效';document.querySelector('#channelForm .dialog-actions').classList.remove('has-draft')}
    function openModelPicker(){
      if(!channelDraft)return;const draft=channelDraft,version=draft.version;
      ModelUI.pick({title:'获取模型列表 · '+($('name').value||'当前渠道'),records:modelRecords(),selected:[...draft.manual,...draft.discovered],channel:draft.index,
        fetchModels:({channel,enrich,signal})=>api('/admin/api/model-discovery',{method:'POST',body:JSON.stringify({...(channel===null?{}:{channel,expected_revision:draft.revision}),enrich,baseUrl:$('baseUrl').value.trim(),type:$('type').value,apiKey:$('apiKey').value,...channelProxyPatch()}),signal}),autoFetch:true
      }).then(result=>{
        if(!result||channelDraft!==draft||draft.version!==version)return;
        for(const record of result.records||[]){draft.records.set(record.id,{...record,baseMetadata:record.inherited_metadata||record.baseMetadata||record.metadata||{}});if(!draft.manual.has(record.id))draft.discovered.add(record.id)}
        const active=new Set([...draft.manual,...draft.discovered]);
        for(const selection of result.selections||[]){const models=selection.models.filter(id=>active.has(id));if(models.length)draft.imports.push({...selection,models})}
        syncModelFields();renderModels();stageHint();
      });
    }
    function addCustom(){if(!channelDraft)return;const draft=channelDraft,version=draft.version;ModelUI.edit({model:'',editableId:true,role:'source',channel:draft.index,editScope:'新增到当前渠道草稿 · 保存渠道后生效',saveLabel:'应用到渠道草稿',record:{metadata:{},override:{}},onSave:async(metadata,model)=>{if(channelDraft!==draft||draft.version!==version)throw new Error('渠道草稿已关闭');if([...draft.manual,...draft.discovered].includes(model))throw new Error('自定义模型 ID 已存在');draft.manual.add(model);draft.records.set(model,{id:model,baseMetadata:{},metadata,override:{}});draft.overrides[model]=metadata;draft.resets.delete(model);syncModelFields();stageHint();renderModels()}})}
  function stageModelRemovals(ids){
    const removed=new Set(ids);
    for(const id of removed){channelDraft.manual.delete(id);channelDraft.discovered.delete(id);channelDraft.selected.delete(id);channelDraft.records.delete(id);delete channelDraft.overrides[id];delete channelDraft.sources[id];channelDraft.candidates.delete(id);channelDraft.completion.delete(id);channelDraft.resets.delete(id)}
    channelDraft.imports=channelDraft.imports.map(snapshot=>({...snapshot,models:snapshot.models.filter(model=>!removed.has(model))})).filter(snapshot=>snapshot.models.length);
    syncModelFields();renderModels();stageHint('已暂存删除 '+removed.size+' 个模型，保存渠道后生效');
  }
  async function removeModel(record){
    if(!channelDraft)return;const refs=modelReferences(record.id);
    if(!confirm('从当前渠道删除 '+record.id+'？'+(refs.length?'影响映射：'+refs.join('、')+'。规则和别名保留，可能无可用模型。':'')+'保存渠道后生效。'))return;
    stageModelRemovals([record.id]);$('references').textContent='';
  }
  async function removeSelectedModels(){
    if(!channelDraft)return;
    const removable=[...channelDraft.selected],refs=[...new Set(removable.flatMap(modelReferences))];
    if(!removable.length)return;
    if(!confirm('从当前渠道删除所选 '+removable.length+' 个模型？'+(refs.length?'影响映射：'+refs.join('、')+'。保留规则和别名，可能无可用模型。':'')+'保存渠道后生效。'))return;
    stageModelRemovals(removable);
  }
  function clearChannelImport(event){if(event?.type==='close'&&$('channelDialog').open)return;clearChannelDraft();document.querySelector('#channelForm button[type="submit"]').disabled=false;const complete=$('completeMetadata');if(complete)complete.disabled=false;}
  async function toggleChannel(index,button){
    button.disabled=true;
    try{await api('/admin/api/channels/'+index+'/enabled',{method:'PUT',body:JSON.stringify({enabled:state.channels[index].weight<0,expected_revision:state.channels[index].revision})});await loadConfig();message('渠道状态已保存')}
    catch(error){message(error.message,true)}finally{button.disabled=false}
  }
   $('fetchModels').textContent='获取上游模型';$('addModel').textContent='添加自定义模型';
   const selectAllButton=document.createElement('button');selectAllButton.type='button';selectAllButton.id='selectAllModels';selectAllButton.textContent='全选当前结果';selectAllButton.onclick=()=>selectVisibleModels(true);
   const clearSelectionButton=document.createElement('button');clearSelectionButton.type='button';clearSelectionButton.id='clearModelSelection';clearSelectionButton.textContent='取消当前结果';clearSelectionButton.onclick=()=>selectVisibleModels(false);
   const selectionCount=document.createElement('span');selectionCount.id='modelSelectionCount';selectionCount.className='hint';selectionCount.setAttribute('role','status');
   $('removeSelected').before(selectAllButton,clearSelectionButton);$('removeSelected').after(selectionCount);
  const completeButton=document.createElement('button');completeButton.type='button';completeButton.textContent='补全缺失参数';completeButton.id='completeMetadata';completeButton.onclick=()=>completeMissingMetadata();
  $('fetchModels').after(completeButton);
  async function completeMissingMetadata(modelId=null){
    if(!channelDraft||channelDraft.completing)return;
    const draft=channelDraft;await draft.metadataReady;if(channelDraft!==draft||draft.completing)return;
    const ids=modelRecords().filter(record=>modelId!==null?record.id===modelId:(!draft.selected.size||draft.selected.has(record.id))&&ModelUI.missingFields(record.metadata).length).map(record=>record.id);
    if(!ids.length){stageHint('所选模型参数完整，无需补全');return;}
    draft.completing=true;draft.parameterBusy=new Set();completeButton.disabled=true;const save=document.querySelector('#channelForm button[type="submit"]');save.disabled=true;
    const counts={complete:0,partial:0,pending:0,unmatched:0,failed:0};const errors=[];
    const fingerprint=connectionFingerprint();draft.controller=new AbortController();
    try{
      for(const id of ids){
        if(channelDraft!==draft)break;
        draft.parameterBusy.clear();draft.parameterBusy.add(id);renderModels();
        stageHint('补全参数 '+(Object.values(counts).reduce((a,b)=>a+b,0)+1)+'/'+ids.length+' · '+id);
        try{
          const data=await ModelUI.api('/admin/api/model-catalog',{method:'POST',body:JSON.stringify({model:id,role:'source',baseUrl:$('baseUrl').value.trim(),type:$('type').value,...(draft.index===null?{}:{channel:draft.index,expected_revision:draft.revision})}),signal:draft.controller.signal});
          if(channelDraft!==draft)break;
          if(connectionFingerprint()!==fingerprint)throw new Error('连接字段已变化，请重新补全');
          const current=modelRecords().find(record=>record.id===id);if(!current)continue;
          if(!ModelUI.missingFields(current.metadata).length){counts.complete++;draft.completion.set(id,'参数已完整');continue}
          if(data.conflict){draft.candidates.set(id,{fingerprint,items:data.candidates||[]});draft.completion.set(id,'待确认：存在不同候选参数');counts.pending++;continue}
          if(!data.candidates?.length){counts.unmatched++;draft.completion.set(id,'未匹配：目录暂无记录');continue}
          const metadata=data.metadata||data.candidates[0].metadata||{};
          applyCatalogMetadata(draft,id,metadata,false);
          draft.candidates.delete(id);
          if(ModelUI.missingFields(modelRecords().find(record=>record.id===id).metadata).length){counts.partial++;draft.completion.set(id,'部分补全：仍有未知字段')}else{counts.complete++;draft.completion.set(id,'完整补全')}
        }catch(error){if(channelDraft!==draft)break;counts.failed++;draft.completion.set(id,'失败：'+error.message);errors.push(id+'：'+error.message);}
      }
      if(channelDraft===draft){renderModels();stageHint('补全完成：完整 '+counts.complete+'，部分 '+counts.partial+'，待确认 '+counts.pending+'，未匹配 '+counts.unmatched+'，失败 '+counts.failed+'。保存渠道后生效'+(errors.length?' · '+errors.join('；'):''));}
    }finally{draft.completing=false;draft.parameterBusy.clear();if(channelDraft===draft){completeButton.disabled=false;save.disabled=false;renderModels();}}
  }
   function connectionFingerprint(){return JSON.stringify(['baseUrl','type','apiKey','proxy','channelProxyMode'].map(key=>$(key).value))}
  function applyCatalogMetadata(draft,id,metadata,replace){
    const current=modelRecords().find(record=>record.id===id);if(!current)return;
    const patch=Object.fromEntries(Object.entries(metadata).filter(([key])=>replace||current.metadata[key]===undefined));
    draft.overrides[id]={...(draft.overrides[id]||{}),...patch};
    draft.sources[id]={...draft.sources[id],...Object.fromEntries(Object.keys(patch).map(key=>[key,'models.dev']))};
  }
  function resolveCandidate(record,candidate,replace){
    const draft=channelDraft,entry=draft?.candidates.get(record.id);
    if(!entry||entry.fingerprint!==connectionFingerprint()){stageHint('连接已变化，请重新补全后选择候选');return}
    if(replace&&!confirm('确认使用该候选替换已有参数？'))return;
    applyCatalogMetadata(draft,record.id,candidate.metadata||{},replace);draft.candidates.delete(record.id);
    draft.completion.set(record.id,ModelUI.missingFields(modelRecords().find(item=>item.id===record.id).metadata).length?'部分补全：已选择候选':'完整补全：已选择候选');
    renderModels();stageHint('候选参数已暂存，可继续行内调整；保存渠道后生效');
  }
  $('channelForm').addEventListener('submit',event=>{if(channelDraft?.completing){event.preventDefault();event.stopImmediatePropagation();stageHint('正在补全参数，请完成后保存渠道');}},true);
   const connectionAdvanced=document.createElement('details');connectionAdvanced.className='connection-advanced';
  const advancedTitle=document.createElement('summary');advancedTitle.textContent='高级设置 · 代理与超时';connectionAdvanced.append(advancedTitle);
   const proxyField=$('proxy').closest('label'),timingFields=$('interval').closest('.grid2');
   const proxyModeField=document.createElement('label');proxyModeField.textContent='渠道代理模式';
   const proxyMode=document.createElement('select');proxyMode.id='channelProxyMode';proxyMode.setAttribute('aria-label','渠道代理模式');
   for(const [value,title] of [['keep','保留当前代理'],['inherit','继承全局代理'],['direct','无代理（直连）'],['custom','自定义代理']]){const option=document.createElement('option');option.value=value;option.textContent=title;proxyMode.append(option)}
   proxyModeField.append(proxyMode);$('channelProxyState').after(proxyModeField);
   proxyField.querySelector('small').textContent='自定义模式填写新地址；保留当前代理时留空不变';
    connectionAdvanced.append($('channelProxyState'),proxyModeField,proxyField,timingFields);
   document.querySelector('#channelForm .form').append(connectionAdvanced);
   proxyMode.addEventListener('change',()=>{if(proxyMode.value!=='custom')$('proxy').value='';syncChannelProxyMode()});
   $('channelForm').addEventListener('input',event=>{if(channelDraft&&!event.target.closest('.model-panel-tools'))stageHint()});
   $('channelForm').addEventListener('change',event=>{if(channelDraft&&!event.target.closest('.model-panel-tools'))stageHint()});
   window.addEventListener('beforeunload',event=>{if(channelDraft?.dirty){event.preventDefault();event.returnValue=''}});
   $('proxy').addEventListener('input',()=>{if($('proxy').value.trim())proxyMode.value='custom';syncChannelProxyMode()});
   function configureChannelProxy(channel,isNew=false){
     channelDraft.proxyOriginal=channel;proxyMode.value=isNew?'inherit':'keep';$('proxy').value='';connectionAdvanced.open=false;syncChannelProxyMode();
   }
   function syncChannelProxyMode(){
     const mode=proxyMode.value,original=channelDraft?.proxyOriginal||{};
     $('proxy').disabled=mode==='direct'||mode==='inherit';$('proxy').required=mode==='custom';
     if(mode==='custom')connectionAdvanced.open=true;
     let text;
     if(mode==='direct'||mode==='keep'&&original.proxyMode==='direct')text='无代理：直连，不使用全局或环境代理';
     else if(mode==='custom')text='使用新输入的渠道代理，保存后生效';
     else if(mode==='inherit')text=state.proxyInfo?.configured?'继承全局代理：'+state.proxyInfo.display:'继承全局代理：当前全局未配置';
     else text=original.effectiveProxyInfo?.configured?'保留当前代理：'+original.effectiveProxyInfo.display:'保留当前配置：未配置代理';
     $('channelProxyState').textContent=text;
   }
   function channelProxyPatch(){
     const mode=proxyMode.value,value=$('proxy').value.trim();
     if(mode==='keep')return value?{proxyMode:'custom',proxy:value}:{};
     return {proxyMode:mode,proxy:mode==='custom'?value:''};
   }
function parseImport(source,type){
  let data,entries,version,inferred='openai-chat';const text=source.trim();
  const readJson=value=>{try{const result=JSON.parse(value);if(!result||typeof result!=='object'||Array.isArray(result))throw new Error();return result}catch{throw new Error('JSON 格式无效，请检查配置对象')}};
  if(text.startsWith('{')||text.startsWith('"'))data=readJson(text.startsWith('{')?text:`{${text}}`);
  else if(/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text)){
    let link;try{link=new URL(text)}catch{throw new Error('导出链接无效')}
    const encoded=link.searchParams.get('data');if(!encoded)throw new Error('导出链接缺少 data 参数');
    version=link.searchParams.get('v');
    try{const base64=encoded.replace(/ /g,'+').replace(/-/g,'+').replace(/_/g,'/');data=readJson(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length/4)*4,'=')),c=>c.charCodeAt(0))))}catch{throw new Error('导出链接 data 不是有效的 Base64 JSON 配置')}
  }else if(/^curl\s/i.test(text)){
    entries=[];
    const url=text.match(/^curl\s+(?:--url\s+)?["']?(https?:\/\/[^\s"'`]+)/i);if(url)entries.push(['baseUrl',url[1]]);
    for(const match of text.matchAll(/(?:^|\s)(?:-H|--header)\s+(["'])(.*?)\1/g)){
      const header=match[2].match(/^(Authorization|x-api-key|x-goog-api-key):\s*(.*?)\s*$/i);if(!header)continue;
      if(/^authorization$/i.test(header[1])){const bearer=header[2].match(/^Bearer\s+(\S+)$/i);if(bearer)entries.push(['apiKey',bearer[1]])}
      else entries.push([/^x-api-key$/i.test(header[1])?'ANTHROPIC_API_KEY':'GEMINI_API_KEY',header[2]]);
    }
  }else{
    entries=[];let body=text,section='';
    // A separately pasted auth.json contributes only OPENAI_API_KEY.
    const auth=text.match(/^\s*\{[\s\S]*\}\s*$/m);
    if(auth){const authData=readJson(auth[0]);if(typeof authData.OPENAI_API_KEY==='string')entries.push(['OPENAI_API_KEY',authData.OPENAI_API_KEY]);body=text.slice(0,auth.index)}
    const root=body.split(/^\s*\[[^\]]+\]/m)[0];
    const selected=root.match(/^\s*model_provider\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/m)?.[1];
    const providers=[...body.matchAll(/^\s*\[model_providers\.([^\]]+)\]\s*(?:#.*)?$/gm)].map(match=>match[1].replace(/^["']|["']$/g,''));
    if(!selected&&new Set(providers).size>1)throw new Error('存在多个 provider，请指定 model_provider 或只粘贴一个渠道');
    if(selected&&providers.length&&!providers.includes(selected))throw new Error('没有找到 model_provider 对应的配置段');
    const provider=selected||providers[0];
    for(const line of body.split(/\r?\n/)){
      const heading=line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);if(heading){section=heading[1].replace(/^model_providers\.["'](.*)["']$/,'model_providers.$1');continue}
      if(section&&section!==`model_providers.${provider}`)continue;
      const match=line.match(/^\s*(?:export\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([a-zA-Z_][\w -]*|地址|密钥|秘钥))\s*[:=：]\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s#;,]+))\s*,?\s*(?:#.*)?$/);
      if(!match)continue;
      let value=match[4]??match[5]??match[6];if(match[4]!==undefined){try{value=JSON.parse(`"${match[4]}"`)}catch{throw new Error('配置字段的字符串转义无效')}}
      entries.push([(match[1]||match[2]||match[3]).trim(),value]);
    }
  }
  if(!entries)entries=[data,data.env,data.options].filter(value=>value&&typeof value==='object'&&!Array.isArray(value)).flatMap(value=>Object.entries(value));
  const normalize=key=>key.toLowerCase().replace(/[_ -]/g,'');
  const baseNames=['baseurl','url','apibase','openaibaseurl','anthropicbaseurl','geminibaseurl','地址'];
  const keyNames=['apikey','experimentalbearertoken','openaiapikey','anthropicapikey','anthropicauthtoken','geminiapikey','googleapikey','密钥','秘钥'];
  const find=names=>{const values=[...new Set(entries.filter(([key,value])=>names.includes(normalize(key))&&typeof value==='string').map(([,value])=>value.trim()).filter(Boolean))];if(values.length>1)throw new Error(`配置中存在多个不同的 ${names[0]}，请只保留一个渠道`);return values[0]};
  const baseUrl=find(baseNames),apiKey=find(keyNames),wire=find(['wireapi']),npm=find(['npm']);
  const recognized=entries.map(([key])=>normalize(key)).filter(key=>baseNames.includes(key)||keyNames.includes(key));
  if(recognized.some(key=>key.startsWith('anthropic')))inferred='claude';else if(recognized.some(key=>/^(gemini|google)/.test(key)))inferred='gemini';
  if(wire==='responses'||npm==='@ai-sdk/openai')inferred='openai-responses';if(wire==='chat')inferred='openai-chat';
  if(!baseUrl||!/^https?:\/\//i.test(baseUrl))throw new Error('缺少明确的 base_url/baseURL 字段');
  if(!apiKey)throw new Error('缺少明确的 apiKey、OPENAI_API_KEY 或 experimental_bearer_token 字段');
  let address;try{address=new URL(baseUrl)}catch{throw new Error('上游地址无效')}
  if(!address.hostname||address.username||address.password||address.search||address.hash)throw new Error('上游地址只能包含协议、主机、端口和路径');
  // Upstream request routes already include /v1.
  const normalizedUrl=baseUrl.replace(/\/v1\/?$/i,'').replace(/\/$/,'');
  const types={'1':'openai-responses','2':'claude','3':'gemini','4':'openai-chat'};
  const targetType=type==='auto'?(types[version]||inferred):type;
  if(!['openai-chat','openai-responses','claude','gemini'].includes(targetType))throw new Error('导入协议无效');
  return {name:find(['name']),baseUrl:normalizedUrl,apiKey,type:targetType};
}
$('importForm').addEventListener('submit',e=>{e.preventDefault();try{const data=parseImport($('importSource').value,$('importType').value);$('importDialog').close();openNewChannel();$('name').value=String(data.name||'Imported');$('baseUrl').value=data.baseUrl;$('apiKey').value=data.apiKey;$('type').value=data.type;$('importSource').value='';$('formTitle').textContent='导入渠道 · 检查后保存'}catch(error){$('importNotice').textContent=`解析失败：${error.message}`}});
$('importDialog').addEventListener('close',()=>{$('importSource').value=''});
$('editorDialog').addEventListener('close',()=>{$('largeEditor').value='';$('applyEditor').onclick=null});
 document.querySelectorAll('textarea:not(#largeEditor):not([hidden])').forEach(field=>{const tools=document.createElement('span');tools.className='field-tools';const expand=document.createElement('button');expand.type='button';expand.textContent='⛶';expand.title='扩大文本编辑';expand.setAttribute('aria-label',expand.title);expand.onclick=()=>{$('editorTitle').textContent='扩大编辑';$('largeEditor').value=field.value;$('applyEditor').onclick=()=>{field.value=$('largeEditor').value;field.dispatchEvent(new Event('input',{bubbles:true}));$('editorDialog').close()};$('editorDialog').showModal();$('largeEditor').focus()};tools.append(expand);field.before(tools)});
