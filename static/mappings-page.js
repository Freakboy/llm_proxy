const initialData = JSON.parse(document.getElementById('initial-data').textContent);
let state={channels:[],modelMap:{}};
const $=id=>document.getElementById(id),api=ModelUI.api;
const drafts=new Map(),metadataCatalogs=new Map(),sourceCatalogs=new Map(),metadataRequests=new Map();
const mappingEditors=new WeakMap();
let configVersion=0;
function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]))}
function notice(text,error=false){$('notice').textContent=(error?'× ':'✓ ')+text;$('notice').className='feedback '+(error?'error':'success')}
function scopeFor(id){return id==='globalRows'?'global':$('channelSelect').value}
function visibleId(scope){return scope==='global'?'globalRows':$('channelSelect').value===scope?'channelRows':null}
function draftFor(scope){
  if(!drafts.has(scope)){
    const channel=state.channels[Number(scope)],map=scope==='global'?state.modelMap:channel?.model_map||channel?.modelMap||{};
    const container=scope==='global'?state:channel;
    const rows=Object.entries(map||{}).map(([from,to])=>({from,to:to.join(', '),parameters:{...(container?.mapping_metadata_overrides?.[from]||{})},parameterMode:container?.mapping_metadata_modes?.[from]||'inherit',selections:scope==='global'?((state.mapping_selection_aliases||[]).includes(from)||state.channels.some(c=>Object.hasOwn(c.global_mapping_selections||{},from))?state.channels.flatMap((c,channel)=>(c.global_mapping_selections?.[from]||[]).map(model=>({channel,model}))):null):(channel?.mapping_selections?.[from]?.map(model=>({channel:Number(scope),model}))??null)}));
    const familyMatching=scope==='global'&&state.mapping_family_matching===true;
    drafts.set(scope,{rows,initial:JSON.stringify(rows),familyMatching,initialFamilyMatching:familyMatching,revision:scope==='global'?state.revision:channel?.revision,saved:new Set(Object.keys(map||{})),imports:[],records:new Map(),saving:false});
  }
  return drafts.get(scope);
}
function targets(value){return [...new Set(value.split(',').map(v=>v.trim()).filter(Boolean))]}
function draftDirty(scope,draft){return JSON.stringify(draft.rows)!==draft.initial||(scope==='global'&&draft.familyMatching!==draft.initialFamilyMatching)}
function changeMatchingMode(enabled){const draft=draftFor('global');if(draft.saving)return;draft.familyMatching=enabled;updateParameters('globalRows')}
async function loadConfig(initial=null){
  if([...drafts.values()].some(draft=>draft.saving)){notice('正在保存，请等待完成后重新读取',true);return}
  const version=++configVersion;
  try{
    const data=await (initial??api('/admin/api/config'));
    if(version!==configVersion)return;
    const stale=[...drafts].some(([scope,draft])=>draft.revision!==(scope==='global'?data.revision:data.channels[Number(scope)]?.revision));
    if(stale){
      const dirty=[...drafts].some(([scope,draft])=>draftDirty(scope,draft));
      if(dirty&&!confirm('配置或渠道顺序已变化。放弃旧草稿并重新读取？取消可保留草稿查看，但旧版本不能直接保存。')){notice('保留旧草稿；配置已变化，请重新读取后确认',true);return}
      drafts.clear();metadataCatalogs.clear();sourceCatalogs.clear();metadataRequests.clear();
    }
    const previous=$('channelSelect').value,requested=new URLSearchParams(location.search).get('channel');
    state=data;
    $('channelSelect').innerHTML=state.channels.map((c,i)=>`<option value="${i}">${esc(c.name)} · ${esc(c.type)}</option>`).join('');
    const selected=previous||requested;
    if(selected!==null&&/^\d+$/.test(selected)&&Number(selected)<state.channels.length)$('channelSelect').value=selected;
    renderRows('globalRows','global');renderChannel();
    notice('配置已读取，保留各渠道未保存草稿');
  }catch(e){if(version===configVersion)notice(e.message,true)}
}
function row(from='',to=''){return `<div class="mapping-row"><div class="mapping-field"><span class="field-caption">请求别名</span><input class="from" value="${esc(from)}" placeholder="客户端使用的名称" aria-label="请求模型"><button type="button" class="expand-field" title="扩大编辑请求模型" aria-label="扩大编辑请求模型" onclick="expandMapping(this)">⛶</button></div><div class="mapping-field"><span class="field-caption">目标模型（路由规则）</span><input class="to" value="${esc(to)}" placeholder="输入路由目标，逗号分隔" aria-label="目标模型"><button type="button" class="expand-field" title="扩大编辑目标模型" aria-label="扩大编辑目标模型" onclick="expandMapping(this)">⛶</button></div><div class="row-actions"><button type="button" onclick="chooseTargets(this)">选择参数来源</button><button type="button" class="danger" onclick="removeRow(this)">移除映射</button></div></div>`}
function expandMapping(button){const field=button.previousElementSibling,targets=field.classList.contains('to');$('mappingEditorTitle').textContent=targets?'目标模型 · 每行一个或逗号分隔':'请求模型';$('mappingEditor').value=targets?field.value.split(',').map(v=>v.trim()).filter(Boolean).join('\n'):field.value;$('applyMappingEditor').onclick=()=>{const value=$('mappingEditor').value;field.value=targets?value.split(/[,\r\n]+/).map(v=>v.trim()).filter(Boolean).join(', '):value.replace(/[\r\n]+/g,'').trim();field.dispatchEvent(new Event('input',{bubbles:true}));$('mappingEditorDialog').close()};$('mappingEditorDialog').showModal();$('mappingEditor').focus()}
function appendRow(id,item){
  $(id).querySelector('.empty')?.remove();
  $(id).insertAdjacentHTML('beforeend',row(item.from,item.to));
  $(id).lastElementChild.draftRow=item;
}
function renderRows(id,scope){
  $(id).dataset.scope=scope;$(id).replaceChildren();
  if(scope==='global'){$('mappingFamilyMatching').checked=draftFor(scope).familyMatching;$('mappingFamilyMatching').disabled=draftFor(scope).saving}
  for(const item of draftFor(scope).rows)appendRow(id,item);
  if(!$(id).childElementCount)$(id).innerHTML='<div class="empty">暂无映射，点击添加开始配置</div>';
  $(id==='globalRows'?'saveGlobal':'saveChannel').disabled=draftFor(scope).saving;
  updateParameters(id);loadMetadata(scope);
}
function addRow(id){
  const scope=scopeFor(id);if(scope===''){notice('请先选择渠道',true);return}
  const item={from:'',to:''};draftFor(scope).rows.push(item);appendRow(id,item);updateParameters(id);
}
function removeRow(button){
  const el=button.closest('.mapping-row'),container=el.parentElement,draft=draftFor(container.dataset.scope);
  draft.rows=draft.rows.filter(item=>item!==el.draftRow);el.remove();updateDirty();
}
function collect(scope){
  const entries=[],seen=new Set(),errors=[];
  draftFor(scope).rows.forEach((item,index)=>{
    const from=item.from.trim(),to=targets(item.to);
    if(!from&&!to.length)return;
    if(!from||!to.length)errors.push('第 '+(index+1)+' 行：请同时填写请求别名和目标模型');
    if(from&&seen.has(from))errors.push('请求别名重复：'+from);
    seen.add(from);entries.push([from,to]);
  });
  if(errors.length)throw new Error(errors.join('\n'));
  return Object.fromEntries(entries);
}
function renderChannel(){
  const scope=$('channelSelect').value;
  if(scope===''){$('channelRows').replaceChildren();$('saveChannel').disabled=true;return}
  renderRows('channelRows',scope);
}
function validatedSelections(scope,selections){
  return (selections||[]).map(selection=>{
    if(!Number.isInteger(selection.channel)||selection.channel<0||!state.channels[selection.channel]||(scope!=='global'&&selection.channel!==Number(scope)))throw new Error('拉取来源渠道无效，请重新选择模型');
    if(!selection.preview)throw new Error('缺少模型快照，请重新拉取');
    return {channel:selection.channel,preview:selection.preview,models:[...new Set(selection.models)],mode:'merge'};
  });
}
function stage(scope,selections,records){
  const draft=draftFor(scope);
  for(const selection of selections){
    const previous=draft.imports.find(item=>item.channel===selection.channel&&item.preview===selection.preview);
    if(previous)previous.models=[...new Set([...previous.models,...selection.models])];
    else draft.imports.push({...selection,models:[...selection.models]});
  }
  for(const record of records)if(record.kind==='model')draft.records.set(record.id,record);
}
function matchedRows(scope,item,records){
  const rules=targets(item.to),alias=item.from.trim();records=[...records];
  for(const [index,channel] of state.channels.entries()){
    if(scope!=='global'&&index!==Number(scope))continue;
    const explicit=scope==='global'?channel.model_map?.[alias]||[]:rules;
    for(const id of explicit){
      if(channel.removed_model_ids?.includes(id)||records.some(record=>record.id===id&&record.origins?.some(origin=>origin.channel===index)))continue;
      const metadata={...ModelUI.canonical(channel.model_metadata?.[id]),...ModelUI.canonical(state.model_metadata_overrides?.[id]),...ModelUI.canonical(channel.model_metadata_overrides?.[id])};
      records.push({id,kind:'model',metadata,origins:[{channel:index,name:channel.name,enabled:channel.weight>=0,unlisted:true,metadata}]});
    }
  }
  return records.filter(record=>record.kind==='model').flatMap(record=>(record.origins||[]).filter(origin=>{
    const channel=state.channels[origin.channel],local=channel?.model_map||{},alias=item.from.trim();
    if(channel?.removed_model_ids?.includes(record.id))return false;
    if(scope!=='global'&&Object.hasOwn(state.modelMap,alias)&&(state.mapping_selection_aliases||[]).includes(alias)&&!(channel.global_mapping_selections?.[alias]||[]).includes(record.id))return false;
    if(scope==='global'&&Object.hasOwn(local,alias))return local[alias].includes(record.id)&&(!channel.mapping_selections?.[alias]||channel.mapping_selections[alias].includes(record.id));
    return rules.some(target=>scope==='global'?ModelUI.matchesTarget(target,record.id,draftFor('global').familyMatching):target===record.id);
  }).map(origin=>{
    const metadata=origin.metadata||record.metadata;
    return {...record,id:JSON.stringify([origin.channel,record.id]),displayId:record.id,concreteTargets:[record.id],origins:[origin],selectable:true,status:origin.unlisted?'显式目标 · 未列出':origin.missing?'上游已缺失':null,originalMetadata:metadata,metadata};
  }));
}
async function pickParameterSource(scope,item){
  if(!item.from.trim())throw new Error('先填写请求别名');
  const data=await api('/admin/api/models'+(scope==='global'?'':'?channel='+scope));
  if(data.revision!==(scope==='global'?state.revision:state.channels[Number(scope)]?.revision))throw new Error('来源模型配置已变化，请重新读取后选择');
  // Offer only concrete sources matched by this draft's route, without applying
  // the alias's parameters or changing the route when a source is selected.
  const rows=matchedRows(scope,item,(data.models||[]).filter(record=>record.kind==='model'))
    .filter(record=>item.selections==null||item.selections.some(selection=>selection.channel===record.origins[0].channel&&selection.model===record.displayId))
    .map(record=>{
    const origin=record.origins[0],metadata=origin.metadata||record.originalMetadata||{};
    return {...record,metadata,inherited_metadata:metadata,originalMetadata:metadata,
    metadata_sources:origin.metadata_sources||{},inherited_metadata_sources:origin.metadata_sources||{},
    selectable:true,status:origin.enabled===false?'参数来源 · 渠道已关闭':'参数来源'};
  });
  return ModelUI.pick({title:'选择参数来源 · '+item.from,context:'仅列出当前映射命中的模型 · 仅赋予参数给 '+item.from+' · 路由目标保持 '+(item.to||'未填写'),
    records:rows,selected:[],selectionMode:'single',applyLabel:'赋予参数',editParameters:true,filterByChannel:true,
    emptyText:'当前映射没有匹配的模型，请检查目标模型与路由筛选',
    editScope:'编辑本次参数副本 · 仅赋予当前别名，不修改源模型或路由',
    channels:state.channels.map((c,i)=>({value:i,label:c.name})),
    fetchParameters:(record,signal)=>api('/admin/api/mapping-catalog',{method:'POST',signal,body:JSON.stringify({targets:record.concreteTargets,channel:record.origins[0].channel,expected_revision:state.channels[record.origins[0].channel].revision})})});
}
async function pickModels(scope){
  const data=await api('/admin/api/models'+(scope==='global'?'':'?channel='+scope));
  if(!visibleId(scope))return null;
  const records=(data.models||[]).filter(record=>record.kind==='model').map(record=>({...record,concreteTargets:[record.id]}));
  return ModelUI.pick({title:'批量选择模型 · 每个模型创建一个别名',records,filterByChannel:true,
    channels:(scope==='global'?state.channels.map((channel,index)=>({...channel,index})):[{...state.channels[Number(scope)],index:Number(scope)}]).map(channel=>({value:channel.index,label:channel.name+' · '+channel.type}))});
}
async function chooseTargets(button){
  const el=button.closest('.mapping-row'),scope=el.parentElement.dataset.scope,item=el.draftRow;
  const ui=mappingEditor(item);if(ui.busy)return;
  const fingerprint=mappingFingerprint(scope,item);
  ui.busy=true;button.disabled=true;refreshMapping(scope);
  try{
    const result=await pickParameterSource(scope,item);
    if(!result)return;
    if(!drafts.get(scope)?.rows.includes(item)||mappingFingerprint(scope,item)!==fingerprint)throw new Error('别名草稿已变化，请重新选择参数来源');
    if(result.records.length!==1)throw new Error('参数来源必须单选一个真实模型');
    item.parameters=ModelUI.canonical(result.records[0].metadata);item.parameterMode='snapshot';
    mappingEditor(item).status='已赋予完整参数副本 · 不改变路由 · 保存映射后生效';
    const id=visibleId(scope),current=id&&[...$(id).querySelectorAll('.mapping-row')].find(row=>row.draftRow===item);
    if(current){current.querySelector('.to').value=item.to;updateParameters(id)}
    notice('参数已赋予别名草稿，路由未改变；保存映射后生效');
  }catch(e){notice(e.message,true)}finally{ui.busy=false;button.disabled=false;if(drafts.get(scope)?.rows.includes(item))refreshMapping(scope)}
}
async function batchImport(id){
  const scope=scopeFor(id);if(scope===''){notice('请先选择渠道',true);return}
  try{
    const result=await pickModels(scope);if(!result||!result.records.length)return;
    const selections=validatedSelections(scope,result.selections);
    $('batchRows').replaceChildren();$('batchError').textContent='';
    for(const record of result.records){
      const row=document.createElement('div');row.className='batch-row';
      const target=document.createElement('span');target.textContent=record.id;
      const label=document.createElement('label');label.textContent='请求别名';
      const input=document.createElement('input');input.value=record.id;input.setAttribute('aria-label','请求别名 '+record.id);
      label.append(input);row.append(target,label);$('batchRows').append(row);
    }
    $('applyBatch').onclick=()=>{
      const names=[...$('batchRows').querySelectorAll('input')].map(input=>input.value.trim());
      const seen=new Set(draftFor(scope).rows.map(item=>item.from.trim()).filter(Boolean)),errors=[];
      names.forEach((name,index)=>{if(!name)errors.push('第 '+(index+1)+' 行：请求别名不能为空');else if(seen.has(name))errors.push('请求别名重复：'+name);seen.add(name)});
      if(errors.length){$('batchError').textContent=errors.join('\n');return}
      const items=names.map((from,index)=>{const record=result.records[index],parameters={...record.templateOverrides};for(const [key,value] of Object.entries(result.parameterChanges?.[record.id]||{})){if(value===undefined)delete parameters[key];else parameters[key]=record.metadata[key]}return {from,to:(record.concreteTargets||[record.id]).join(', '),...(Object.keys(parameters).length?{parameters}:{})}});
      stage(scope,selections,result.records.map(record=>({...record,metadata:record.originalMetadata??record.metadata})));draftFor(scope).rows.push(...items);
      const currentId=visibleId(scope);
      if(currentId){for(const item of items)appendRow(currentId,item);updateParameters(currentId)}
      $('batchDialog').close();notice('已添加 '+items.length+' 个别名草稿，保存映射后生效');
    };
    $('batchDialog').showModal();
  }catch(e){notice(e.message,true)}
}
async function saveMapping(scope){
  const draft=draftFor(scope);if(draft.saving)return;
  const saveButton=scope==='global'?$('saveGlobal'):$('saveChannel');let errorBox=saveButton.parentElement.querySelector('.save-error');
  if(!errorBox){errorBox=document.createElement('div');errorBox.className='save-error';errorBox.setAttribute('role','alert');saveButton.before(errorBox)}errorBox.textContent='';
  try{
    const modelMap=collect(scope),referenced=new Set(Object.values(modelMap).flat()),savedRows=JSON.stringify(draft.rows),savedFamilyMatching=draft.familyMatching,beforeState=state;
    const model_imports=draft.imports.map(item=>({...item,models:item.models.filter(id=>referenced.has(id))})).filter(item=>item.models.length);
    draft.saving=true;
    if(scope==='global')$('mappingFamilyMatching').disabled=true;
    const button=scope==='global'?$('saveGlobal'):$('saveChannel');if(visibleId(scope))button.disabled=true;
    const mapping_parameters=Object.fromEntries(draft.rows.filter(item=>item.parameters!==undefined&&Object.hasOwn(modelMap,item.from.trim())).map(item=>[item.from.trim(),item.parameters]));
    const mapping_parameter_modes=Object.fromEntries(draft.rows.filter(item=>Object.hasOwn(modelMap,item.from.trim())).map(item=>[item.from.trim(),item.parameterMode||'inherit']));
    // Do not rewrite or revalidate legacy routing choices for parameter-only edits.
    const previousRows=new Map(JSON.parse(draft.initial).map(item=>[item.from.trim(),item]));
    const mapping_selections=Object.fromEntries(draft.rows.filter(item=>Object.hasOwn(modelMap,item.from.trim())&&JSON.stringify(item.selections??null)!==JSON.stringify(previousRows.get(item.from.trim())?.selections??null)).map(item=>[item.from.trim(),item.selections??null]));
    const saved=await api(scope==='global'?'/admin/api/config':`/admin/api/channels/${scope}/model-map`,{method:'PUT',body:JSON.stringify({modelMap,model_imports,mapping_parameters,mapping_parameter_modes,mapping_selections,...(scope==='global'?{mapping_family_matching:savedFamilyMatching}:{}),expected_revision:draft.revision})});
    draft.revision=saved.revision;draft.initial=savedRows;
    draft.initialFamilyMatching=savedFamilyMatching;
    draft.saved=new Set(Object.keys(modelMap));
    // Remove only committed IDs; edits made while saving remain staged.
    draft.imports=draft.imports.map(item=>{const sent=model_imports.find(sent=>sent.channel===item.channel&&sent.preview===item.preview);return {...item,models:item.models.filter(id=>!sent?.models.includes(id))}}).filter(item=>item.models.length);
    const fresh=saved.config||await api('/admin/api/config');
    const acknowledged=scope==='global'?saved.revision:saved.config_revision;
    // Only rebase our own acknowledged change. Never bless a stale draft after
    // an external update, even if a later GET has already advanced page state.
    const ownChange=saved.previous_config_revision===beforeState.revision&&fresh.revision===acknowledged;
    const global=drafts.get('global');
    if(scope!=='global'&&ownChange&&global?.revision===beforeState.revision)global.revision=fresh.revision;
    state=fresh;metadataRequests.clear();metadataCatalogs.clear();sourceCatalogs.clear();
    await Promise.all([...new Set(['global',$('channelSelect').value].filter(value=>value!==''))].map(loadMetadata));
    notice(scope==='global'?'全局映射已保存':'渠道映射已保存');
  }catch(e){errorBox.textContent='× 保存失败：'+e.message;notice('保存失败：'+e.message,true)}finally{
    draft.saving=false;if(scope==='global')$('mappingFamilyMatching').disabled=false;const id=visibleId(scope);if(id){$(scope==='global'?'saveGlobal':'saveChannel').disabled=false;updateParameters(id)}
  }
}
function saveGlobal(){return saveMapping('global')}
function saveChannel(){const scope=$('channelSelect').value;if(scope!=='')return saveMapping(scope)}
function selectedParameters(scope,item){
  if(item.parameterMode==='snapshot')return {};
  const catalog=sourceCatalogs.get(scope),draft=draftFor(scope);
  const pairs=matchedRows(scope,item,[...new Map([...(catalog||[]),...draft.records]).values()]).filter(record=>
    record.selectable&&(scope!=='global'||record.origins[0].enabled!==false)&&
    (item.selections==null||item.selections.some(s=>s.channel===record.origins[0].channel&&s.model===record.displayId)));
  const inherited=metadataIntersection(pairs.map(record=>record.metadata||{}));
  // Channel alias parameters inherit the global alias default, not vice versa.
  if(scope==='global')return inherited;
  return {...(state.mapping_metadata_modes?.[item.from.trim()]==='snapshot'?{}:inherited),...(state.mapping_metadata_overrides?.[item.from.trim()]||{})};
}
const metadataIntersection=ModelUI.intersection;
function effectiveMappingParameters(scope,item){
  const parameters=mappingOverrides(scope,item);
  if(scope!=='global')return {...selectedParameters(scope,item),...parameters};
  const pairs=matchedRows(scope,item,[...(sourceCatalogs.get(scope)?.values()||[])]).filter(record=>
    record.origins[0].enabled!==false&&(item.selections==null||item.selections.some(s=>s.channel===record.origins[0].channel&&s.model===record.displayId)));
  if(!pairs.length)return parameters;
  return metadataIntersection(pairs.map(record=>{
    const channel=state.channels[record.origins[0].channel],alias=item.from.trim();
    const global={...(item.parameterMode==='snapshot'?{}:record.metadata),...parameters};
    return {...(channel.mapping_metadata_modes?.[alias]==='snapshot'?{}:global),...(channel.mapping_metadata_overrides?.[alias]||{})};
  }));
}
function updateParameters(id){
  updateDirty();
  const scope=$(id).dataset.scope,catalog=metadataCatalogs.get(scope),draft=draftFor(scope);
  $(id).querySelectorAll('.mapping-row').forEach(el=>{
    let info=el.querySelector('.parameter-info');
    if(!info){info=document.createElement('div');info.className='parameter-info';info.append(document.createElement('span'));el.append(info)}
    const item=el.draftRow,model=item.from.trim();
    let matches=el.querySelector('.mapping-matches');
    if(!matches){matches=document.createElement('details');matches.className='mapping-matches';matches.style.gridColumn='1/-1';el.append(matches)}
    matches.replaceChildren();matches.hidden=!targets(item.to).length;
    if(!matches.hidden){
      const pairs=matchedRows(scope,item,[...(sourceCatalogs.get(scope)?.values()||[])]).filter(record=>record.selectable&&(item.selections==null||item.selections.some(s=>s.channel===record.origins[0].channel&&s.model===record.displayId)));
      const records=pairs.map(record=>({...record,id:record.displayId}));
      const channels=new Set(records.flatMap(record=>(record.origins||[]).filter(origin=>origin.enabled!==false).map(origin=>origin.channel)));
      matches.classList.toggle('no-targets',!channels.size);const summary=document.createElement('summary');summary.textContent=channels.size?'✓ 路由匹配 '+records.reduce((n,r)=>n+r.origins.length,0)+' 个渠道模型 · '+channels.size+' 个启用渠道':'! 无可用模型';matches.append(summary);
      for(const record of records){const line=document.createElement('p');line.className='matched-preview';const name=document.createElement('code');name.textContent=record.id;name.title=record.id;const channel=document.createElement('span');channel.textContent=record.origins[0].name+(record.origins[0].enabled===false?' · 已关闭':' · 启用');line.append(name,channel);matches.append(line)}
      if(!records.length){const line=document.createElement('p');line.textContent='暂无渠道提供该目标；不会自动转发到其他型号。';matches.append(line)}
    }
    info.querySelector('span').textContent=!model?'填写请求别名后设置参数':ModelUI.summary(effectiveMappingParameters(scope,item))+(item.parameterMode==='snapshot'?' · 独立参数副本':' · 继承默认参数');
    let holder=el.querySelector('.mapping-parameters');
    if(!holder){holder=document.createElement('div');holder.className='mapping-parameters';el.append(holder)}
    if(!model){holder.replaceChildren();return}
    const ui=mappingEditor(item),inherited_metadata=selectedParameters(scope,item);
    ModelUI.renderList(holder,{records:[{id:model,kind:'alias',metadata:{...inherited_metadata,...mappingOverrides(scope,item)},inherited_metadata,completion:ui.status}],
      expanded:ui.expanded,modelHeading:'请求别名',originHeading:'作用范围',editScope:'仅修改当前请求别名 · 不修改渠道原模型 · 保存映射后生效',autoLabel:'获取参数',busyIds:ui.busy?new Set([model]):new Set(),
      onAuto:()=>chooseTargets(el.querySelector('.row-actions button')),
      onParameterChange:(_,patch)=>{
        if(Object.keys(patch).length===6&&Object.values(patch).every(value=>value===undefined)){item.parameterMode='inherit';queueMicrotask(()=>refreshMapping(scope))}
        item.parameters={...mappingOverrides(scope,item)};
        for(const [key,value] of Object.entries(patch)){if(value===undefined)delete item.parameters[key];else item.parameters[key]=value}
        info.querySelector('span').textContent=ModelUI.summary(effectiveMappingParameters(scope,item))+' · 参数已暂存，保存映射后生效';
        updateDirty();
      }});
  });
}
function mappingOverrides(scope,item){return item.parameters??metadataCatalogs.get(scope)?.get(item.from.trim())?.override??{}}
function mappingEditor(item){if(!mappingEditors.has(item))mappingEditors.set(item,{expanded:new Set(),status:''});return mappingEditors.get(item)}
function mappingFingerprint(scope,item){return JSON.stringify([scope,item.from,item.to,item.selections,item.parameters,item.parameterMode,draftFor(scope).revision,draftFor(scope).familyMatching])}
function refreshMapping(scope){const id=visibleId(scope);if(id)updateParameters(id)}
function updateDirty(){
  for(const scope of ['global',$('channelSelect').value]){
    if(!drafts.has(scope))continue;const draft=drafts.get(scope),dirty=draftDirty(scope,draft);
    const button=$(scope==='global'?'saveGlobal':'saveChannel');let bar=button.parentElement.querySelector('.draft-bar');
    if(!bar){bar=document.createElement('div');bar.className='draft-bar';bar.append(document.createElement('span'));const discard=document.createElement('button');discard.type='button';discard.textContent='放弃修改';bar.append(discard);button.before(bar)}
    const discard=bar.querySelector('button');discard.disabled=draft.saving;
    discard.onclick=()=>{const id=visibleId(scope);if(!id||draft.saving||!confirm('放弃该区域未保存的修改？'))return;drafts.delete(scope);renderRows(id,scope)};
    bar.hidden=!dirty;bar.querySelector('span').textContent='● 有未保存修改 · 保存映射后生效';
  }
}
window.addEventListener('beforeunload',event=>{if([...drafts].some(([scope,draft])=>draftDirty(scope,draft))){event.preventDefault();event.returnValue=''}});
async function loadMetadata(scope){
  const token={};metadataRequests.set(scope,token);
  try{
    const [data,sources]=await Promise.all([api('/admin/api/model-metadata'+(scope==='global'?'':'?channel='+scope)),api('/admin/api/models'+(scope==='global'?'':'?channel='+scope))]);
    if(metadataRequests.get(scope)!==token)return;
    const expected=scope==='global'?state.revision:state.channels[Number(scope)]?.revision;
    if(data.revision!==expected||(sources.revision&&sources.revision!==expected))throw new Error('参数目录版本已变化，请重新读取配置');
    metadataCatalogs.set(scope,new Map((data.models||[]).map(record=>[record.id,record])));
    sourceCatalogs.set(scope,new Map((sources.models||[]).filter(record=>record.kind==='model').map(record=>[record.id,record])));
  }catch{if(metadataRequests.get(scope)!==token)return;metadataCatalogs.set(scope,null);sourceCatalogs.set(scope,null)}
  const id=visibleId(scope);if(id)updateParameters(id);
}
for(const id of ['globalRows','channelRows'])$(id).addEventListener('input',event=>{
  if(!event.target.matches('.from,.to'))return;
  const el=event.target.closest('.mapping-row');if(!el)return;
  el.draftRow.from=el.querySelector('.from').value;el.draftRow.to=el.querySelector('.to').value;
  mappingEditor(el.draftRow).status='';
  if(event.target.classList.contains('to'))el.draftRow.selections=null;
  updateParameters(id);updateDirty();
});
loadConfig(initialData);
