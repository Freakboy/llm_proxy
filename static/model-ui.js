(function () {
  'use strict';
  const modalities = ['text', 'image', 'audio', 'video', 'pdf'];
  const modalityLabels = {text: '文本', image: '图片', audio: '音频', video: '视频', pdf: '文档'};
  const fields = {context_length: '上下文长度', max_output_tokens: '最大输出', input_modalities: '输入能力', output_modalities: '输出能力', reasoning: '推理能力', tool_call: '工具调用'};
  let serial = 0;
  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function button(text, handler, className) {
    const el = node('button', className, text);
    el.type = 'button';
    el.addEventListener('click', handler);
    return el;
  }
  function label(text, input) {
    const el = node('label', 'mui-field');
    input.setAttribute('aria-label', text);
    el.append(node('span', '', text), input);
    return el;
  }
  function input(type, placeholder) {
    const el = node('input');
    el.type = type;
    if (placeholder) el.placeholder = placeholder;
    return el;
  }
  function option(select, value, text) {
    const el = node('option', '', text);
    el.value = value;
    select.append(el);
  }
  function canonical(metadata) {
    const result = {};
    for (const field of ['context_length', 'max_output_tokens']) {
      const value = metadata?.[field];
      if (Number.isSafeInteger(value) && value >= (field === 'context_length' ? 1 : 0)) result[field] = value;
    }
    for (const field of ['reasoning', 'tool_call']) {
      if (typeof metadata?.[field] === 'boolean') result[field] = metadata[field];
    }
    for (const field of ['input_modalities', 'output_modalities']) {
      if (Array.isArray(metadata?.[field])) result[field] = [...new Set(metadata[field].filter(value => modalities.includes(value)))];
    }
    return result;
  }
  async function api(url, options = {}) {
    const target = new URL(url, location.href);
    if (target.origin !== location.origin) throw new Error('仅允许同源 API 请求');
    const headers = new Headers(options.headers);
    if (options.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    let response;
    try { response = await fetch(target.href, {...options, headers, credentials: 'same-origin', mode: 'same-origin'}); }
    catch (error) { error.status = 0; error.data = null; throw error; }
    let data;
    try { data = await response.json(); }
    catch (_) {
      const error = new Error('服务响应不是有效 JSON');
      error.status = response.status;
      error.data = null;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(typeof data?.error === 'string' ? data.error : '请求失败 (' + response.status + ')');
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }
  function summary(metadata = {}) {
    const m = canonical(metadata);
    const yesNo = value => value === undefined ? '未识别' : value ? '支持' : '不支持';
    return '上下文 ' + tokens(m.context_length) + ' / 最大输出 ' + tokens(m.max_output_tokens) +
      ' · 推理 ' + yesNo(m.reasoning) + ' · 图片输入 ' + yesNo(m.input_modalities === undefined ? undefined : m.input_modalities.includes('image'));
  }
  function tokens(value) {
    if (value === undefined) return '未识别';
    if (value === 0) return '0';
    const unit = value % 1024 === 0 ? 1024 : 1000;
    if (value >= unit * unit) return Number((value / (unit * unit)).toFixed(2)) + 'M';
    if (value >= unit) return Number((value / unit).toFixed(2)) + 'K';
    return String(value);
  }
  function fingerprint(metadata) {
    const m = canonical(metadata);
    return JSON.stringify(Object.keys(m).sort().map(key => [key, Array.isArray(m[key]) ? [...m[key]].sort() : m[key]]));
  }
  function intersection(records) {
    const result={};
    if(!records.length)return result;
    for(const key of Object.keys(fields)){
      if(records.some(record=>record[key]===undefined))continue;
      const values=records.map(record=>record[key]);
      result[key]=Array.isArray(values[0])?values[0].filter(value=>values.every(items=>items.includes(value))):typeof values[0]==='number'?Math.min(...values):values.every(Boolean);
    }
    return result;
  }
  function missingFields(metadata) {return Object.keys(fields).filter(key=>metadata?.[key]===undefined)}
  function matchesTarget(target,model,familyMatching=false){
    if(familyMatching!==true)return target===model;
    const candidate=target.includes('/')?model:model.slice(model.lastIndexOf('/')+1);
    return candidate===target||candidate.startsWith(target+'-');
  }
  function patchedMetadata(record,patch){
    const metadata={...record.metadata},inherited=record.inherited_metadata||record.originalMetadata||record.baseMetadata||{};
    for(const [key,value] of Object.entries(patch)){
      if(value!==undefined)metadata[key]=value;
      else if(inherited[key]!==undefined)metadata[key]=inherited[key];
      else delete metadata[key];
    }
    return metadata;
  }
  // All settings entry points share controls, value semantics and validation.
  // The caller owns persistence; undefined removes an override, not a false/zero value.
  function parameterForm(metadata, onChange, scope) {
    const panel = node('div', 'mui-parameter-form mui-fields');
    const live = node('div', 'mui-live'), feedback = node('p', 'mui-hint mui-form-feedback');
    feedback.setAttribute('role', 'status');
    const inputs = {}, readouts = {}, chips = {}, checks = {};
    let current = canonical(metadata);
    if (scope) panel.append(node('div', 'mui-editor-scope', scope));
    panel.append(live);
    function emit(key, value) {
      current[key] = value;
      const effective = onChange?.({[key]: value});
      if (effective) current = canonical(effective);
      refresh(key);
      feedback.textContent = Object.values(inputs).some(field => !field.validity.valid)
        ? '容量必须是有效的安全整数，上下文至少为 1，输出允许为 0'
        : '有未保存修改 · 随当前草稿保存后生效';
    }
    const pair = node('div', 'mui-pair');
    for (const key of ['context_length', 'max_output_tokens']) {
      const field = input('number', '未识别');
      field.min = key === 'context_length' ? '1' : '0'; field.max = String(Number.MAX_SAFE_INTEGER); field.step = '1';
      inputs[key] = field;
      const section = node('section', 'mui-capacity'), shortcuts = node('div', 'mui-chips');
      readouts[key] = node('p', 'mui-token-readout'); chips[key] = shortcuts;
      const values = key === 'context_length' ? [[32,'32K'],[128,'128K'],[200,'200K'],[256,'256K'],[1024,'1M']] : [[8,'8K'],[16,'16K'],[32,'32K'],[64,'64K'],[128,'128K']];
      for (const [size, text] of values) {
        const chip = button(text, () => { field.value = size * 1024; emit(key, size * 1024); });
        chip.dataset.value = size * 1024; shortcuts.append(chip);
      }
      field.addEventListener('input', () => {
        const valid = field.validity.valid;
        field.setAttribute('aria-invalid', String(!valid));
        if (!valid) { feedback.textContent = '容量必须是有效的安全整数，上下文至少为 1，输出允许为 0'; return; }
        emit(key, field.value === '' ? undefined : Number(field.value));
      });
      section.append(label(fields[key] + '（tokens）', field), readouts[key], shortcuts,
        node('p', 'mui-hint', key === 'context_length' ? '输入与输出合计容量；支持自定义精确数值。' : '一次回答的最大输出；0 为有效值。'));
      pair.append(section);
    }
    panel.append(pair);
    function checkGroup(key, title, entries) {
      const group = node('fieldset', 'mui-capability-group'), choices = node('div', 'mui-choices');
      group.append(node('legend', '', title)); checks[key] = [];
      for (const [value, text, accessible] of entries) {
        const check = input('checkbox'), item = node('label', 'mui-check'), state = node('span', 'mui-check-state');
        check.setAttribute('aria-label', accessible); check.value = value;
        check.addEventListener('change', () => {
          if (key.endsWith('_modalities')) {
            const values = new Set(current[key] || []);
            if (check.checked) values.add(value); else values.delete(value);
            emit(key, modalities.filter(item => values.has(item)));
          } else emit(key, check.checked);
        });
        checks[key].push({check, state, value}); item.append(check, document.createTextNode(text), state); choices.append(item);
      }
      group.append(choices, button('恢复自动', () => emit(key, undefined), 'mui-field-reset'));
      return group;
    }
    panel.append(checkGroup('input_modalities', '输入能力', modalities.map(key => [key, modalityLabels[key], modalityLabels[key] + '支持'])));
    const booleans = node('div', 'mui-pair');
    for (const key of ['reasoning', 'tool_call']) booleans.append(checkGroup(key, fields[key], [[key, key === 'reasoning' ? '推理' : '工具', key === 'reasoning' ? '推理支持' : '工具支持']]));
    panel.append(booleans);
    const advanced = node('details', 'mui-output-fields');
    advanced.append(node('summary', '', '输出类型（高级）'), checkGroup('output_modalities', '输出能力', modalities.map(key => [key, modalityLabels[key], '输出' + modalityLabels[key] + '支持'])));
    panel.append(advanced, node('p', 'mui-hint', '横线表示未识别；勾选支持、取消勾选不支持。设置输入或输出类型后，未勾选的类型视为不支持；恢复自动会移除该项手动设置。'), feedback);
    function refresh(changedKey, replace = false) {
      live.textContent = summary(current);
      for (const key of Object.keys(inputs)) {
        if (replace || key === changedKey || inputs[key].validity.valid) {
          inputs[key].value = current[key] ?? ''; inputs[key].removeAttribute('aria-invalid');
        }
        readouts[key].textContent = format(current[key]);
        for (const chip of chips[key].children) chip.setAttribute('aria-pressed', String(current[key] === Number(chip.dataset.value)));
      }
      for (const [key, controls] of Object.entries(checks)) for (const {check, state, value} of controls) {
        const known = current[key] !== undefined, supported = key.endsWith('_modalities') ? current[key]?.includes(value) : current[key];
        check.checked = supported === true; check.indeterminate = !known;
        state.textContent = known ? (supported ? '支持' : '不支持') : '未识别';
      }
    }
    function capture() {
      const result = canonical(current);
      for (const [key, field] of Object.entries(inputs)) {
        if (!field.validity.valid) throw new Error('容量必须是有效的安全整数，上下文至少为 1，输出允许为 0');
        if (field.value === '') delete result[key]; else result[key] = Number(field.value);
      }
      return result;
    }
    refresh();
    return {element: panel, capture, fill(metadata) { current = canonical(metadata); refresh(undefined, true); feedback.textContent = ''; }};
  }
  function renderList(container, {records = [], search = '', selected, selectionMode = 'multiple', onToggle, onEdit, onAuto, autoLabel = '获取参数', autoDisabled = false, busyIds, onRemove, canRemove, removeReason, onParameterChange, onResolve, editScope = '参数修改仅进入草稿 · 保存后生效', modelHeading = '上游模型', originHeading = '渠道', selectOnEdit = false, expanded = new Set(), emptyText = '没有匹配的模型'}) {
    const list = node('div', 'mui-list');
    const single = selectionMode === 'single', selectionName = 'mui-selection-' + (++serial);
    function selectRecord(record, checked) {
      if (single && checked) {
        selected.clear();
        for (const row of list.querySelectorAll('.mui-row')) row.classList.remove('is-selected');
      }
      if (checked) selected.add(record.id); else selected.delete(record.id);
    }
    const columns=node('div','mui-columns');columns.append(node('span','',modelHeading),node('span','',originHeading),node('span','','状态'),node('span','','操作'));list.append(columns);
    const query = String(search).toLocaleLowerCase();
    for (const record of records) {
      if (typeof record.id !== 'string' || !record.id.toLocaleLowerCase().includes(query)) continue;
      const row = node('div', 'mui-row');
      const content = node('div', 'mui-model');
      const displayId=record.displayId||record.id;
      const id = node('span', 'mui-id', displayId);id.title=displayId;
      const namebar = node('div', 'mui-namebar');
      row.classList.toggle('is-selected',selected?.has(record.id));
      if (selected instanceof Set) {
        const checkbox = input(single ? 'radio' : 'checkbox');
        checkbox.name = selectionName; checkbox.dataset.muiSelection = '';
        checkbox.checked = selected.has(record.id);
        checkbox.disabled=record.selectable===false;
        checkbox.setAttribute('aria-label', '选择 ' + displayId);
        checkbox.addEventListener('change', () => {
          selectRecord(record, checkbox.checked);
          row.classList.toggle('is-selected',checkbox.checked);
          if (onToggle) onToggle(record, checkbox.checked);
        });
        const title = node('label', 'mui-check mui-title');
        title.append(checkbox, id);
        namebar.append(title);
      } else {
        const title = node('div', 'mui-title');title.append(id);namebar.append(title);
      }
      // Keep buttons outside the selection label: copying must never toggle a row.
      const nameActions = node('div', 'mui-name-actions');
      const copyStatus = node('span', 'mui-copy-status');
      copyStatus.setAttribute('role', 'status');
      const copy = button('', async () => {
        try {
          await navigator.clipboard.writeText(displayId);
          copy.title = '已复制';copy.dataset.state = 'success';
          copyPath.setAttribute('d', 'm5 12 4 4L19 6');copyStatus.textContent = '已复制完整模型 ID';
        } catch {
          copy.title = '复制失败，请手动复制';copy.dataset.state = 'error';
          copyStatus.textContent = '复制失败，请在弹窗中手动复制完整模型 ID';
          const view = modal('复制失败 · 完整模型 ID');
          view.body.append(node('pre', 'mui-full-id', displayId));
          view.footer.append(button('关闭', () => view.finish(null)));
        }
      }, 'mui-copy');
      copy.title = '复制模型 ID';copy.setAttribute('aria-label', '复制模型 ID');
      const copyIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      copyIcon.setAttribute('viewBox', '0 0 24 24');copyIcon.setAttribute('aria-hidden', 'true');
      copyIcon.setAttribute('fill', 'none');copyIcon.setAttribute('stroke', 'currentColor');copyIcon.setAttribute('stroke-width', '1.8');
      const copyPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      copyPath.setAttribute('d', 'M9 9h11v11H9z M5 15H3V3h12v2');copyIcon.append(copyPath);copy.append(copyIcon);
      nameActions.append(copy, copyStatus);
      if (onAuto) {
        const fetch = button(busyIds?.has(record.id) ? '获取中...' : autoLabel, () => onAuto(record), 'mui-fetch');
        fetch.disabled = autoDisabled || !!busyIds?.has(record.id);nameActions.append(fetch);
      }
      namebar.append(nameActions);content.append(namebar);
      const tags = node('div', 'mui-tags');
      for (const origin of record.origins || []) {
        tags.append(node('span', 'mui-tag', (origin.name ?? ('渠道 ' + origin.channel)) +
          (origin.enabled===false?' · 已关闭':'') + (origin.missing?' · 上游已缺失':'') + (origin.manual ? ' · 自定义' : '')));
      }
      if(!tags.childNodes.length)tags.append(node('span','mui-tag',record.kind==='alias'?'请求别名':'当前渠道'));
      const missing=missingFields(record.metadata);
      const state=node('div','mui-state');state.append(node('span','mui-status-badge '+(record.origins?.[0]?.enabled===false?'muted':'good'),record.kind==='alias'?'别名参数':record.status|| (record.origins?.[0]?.enabled===false?'○ 已关闭':'● 启用')));
      state.append(node('span','mui-summary',missing.length?'待补全':'参数完整'));
      if(record.completion){const completion=node('div','mui-completion',record.completion);completion.title=record.completion;state.append(completion)}
      row.append(content,tags,state);
      const actions = node('div', 'mui-actions');
      let inlineEditor;
      if(onResolve&&record.candidates?.length){
        const choices=node('div','mui-inline-holder');choices.hidden=true;
        const replace=input('checkbox'),replaceLabel=node('label','mui-check');
        replace.setAttribute('aria-label','替换已有参数 '+record.id);
        replaceLabel.append(replace,document.createTextNode('同时替换已有参数（默认仅补缺失）'));choices.append(replaceLabel);
        for(const candidate of record.candidates){
          const card=node('div','mui-candidate');
          card.append(node('strong','',(candidate.provider||'')+' / '+candidate.id),describe(candidate.metadata),button('采用此候选',()=>onResolve(record,candidate,replace.checked)));
          choices.append(card);
        }
        actions.append(button('选择补全候选',()=>{choices.hidden=!choices.hidden}));row.append(choices);
      }
      if(onParameterChange){
        const holder=node('div','mui-inline-holder');holder.hidden=!expanded.has(record.id);
        const change=patch=>{
          if(selectOnEdit&&selected instanceof Set&&record.selectable!==false&&!selected.has(record.id)){
            selectRecord(record,true);content.querySelector('[data-mui-selection]').checked=true;
            row.classList.add('is-selected');
            if(onToggle)onToggle(record,true);
          }
          onParameterChange(record,patch);
          const metadata=patchedMetadata(record,patch);
          record.metadata=metadata;
          const provenance=holder.querySelector('.mui-provenance');
          if(provenance){const next=provenanceInfo(record);next.open=provenance.open;provenance.replaceWith(next)}
          state.querySelector('.mui-summary').textContent=missingFields(metadata).length?'待补全':'参数完整';
          return metadata;
        };
        const makeEditor=()=>{
          const editor=parameterForm(record.metadata,change,editScope).element;
          editor.append(button('恢复自动参数',()=>{change(Object.fromEntries(Object.keys(fields).map(key=>[key,undefined])));holder.replaceChildren(makeEditor())}));
          if(record.metadata_sources)editor.append(provenanceInfo(record));
          return editor;
        };
        if(expanded.has(record.id))holder.append(makeEditor());
        actions.append(button('设置',()=>{const opening=holder.hidden;for(const el of list.querySelectorAll('.mui-inline-holder'))el.hidden=true;expanded.clear();holder.hidden=!opening;if(opening){expanded.add(record.id);if(!holder.childNodes.length)holder.append(makeEditor())}},'mui-settings'));
        inlineEditor=holder;
      }else if (onEdit) actions.append(button('设置', () => onEdit(record), 'mui-settings'));
      if (onRemove) {
        const remove = button('移除', () => onRemove(record), 'mui-danger');
        remove.disabled = canRemove ? !canRemove(record) : record.removable === false;
        const reason=removeReason?.(record);
        if(reason){remove.title=reason;content.append(node('div','mui-hint',reason))}
        actions.append(remove);
      }
      if (busyIds?.has(record.id)) for (const action of actions.children) if (!action.classList.contains('mui-settings')) action.disabled = true;
      if (actions.childNodes.length) row.append(actions);
      if(inlineEditor)row.append(inlineEditor);
      if(selected instanceof Set)row.addEventListener('click',event=>{if(record.selectable===false||event.target.closest('button,input,label,select,textarea,a,.mui-inline-holder'))return;const checkbox=content.querySelector('[data-mui-selection]');checkbox.checked=single?true:!checkbox.checked;checkbox.dispatchEvent(new Event('change'))});
      list.append(row);
    }
    if (list.childNodes.length===1) list.append(node('p', 'mui-empty', emptyText));
    container.replaceChildren(list);
  }
  function modal(title) {
    const dialog = node('dialog', 'mui-dialog');
    dialog.setAttribute('aria-labelledby', 'mui-title-' + (++serial));
    const head = node('div', 'mui-head');
    const heading = node('h2', '', title);
    heading.id = 'mui-title-' + serial;
    const body = node('div', 'mui-body');
    const status = node('div', 'mui-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const footer = node('div', 'mui-footer');
    const controller = new AbortController();
    let active = true, resolve;
    const promise = new Promise(done => { resolve = done; });
    function finish(value) {
      if (!active) return;
      active = false;
      controller.abort();
      dialog.close();
      dialog.remove();
      resolve(value);
    }
    head.append(heading, button('关闭', () => finish(null)));
    dialog.append(head, body, status, footer);
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
    document.body.append(dialog);
    dialog.showModal();
    return {dialog, body, status, footer, promise, finish, signal: controller.signal, get active() { return active; }};
  }
  async function pick(options = {}) {
    const view = modal(options.title || '选择模型');
    const known = new Map();
    const selected = new Set(options.selected || []);
    const single = options.selectionMode === 'single';
    if (single && selected.size > 1) selected.clear();
    for (const record of options.records || []) if (typeof record.id === 'string') known.set(record.id, record);
    for (const id of selected) if (!known.has(id)) known.set(id, {id, metadata: {}});
    const snapshots = new Map();
    const expanded=new Set(), parameterChanges=new Map();
    const parameterRequests=new Map(),parameterBusy=new Set();
    let channel = options.channel ?? null, fetchVersion = 0, fetchController;
    const tools = node('div', 'mui-tools');
    let group;
    if(options.groups){
      group=node('select');option(group,'all','全部模型与映射');option(group,'model','渠道原始模型');option(group,'mapping','已有映射');
      group.value='all';
      group.addEventListener('change',render);tools.append(label('选择来源',group));
    }
    let source;
    if (options.channels) {
      source = node('select');
      option(source, '', options.filterByChannel ? '全部渠道' : '请选择拉取来源渠道');
      for (const item of options.channels) option(source, String(item.value), item.label);
      source.value = channel === null ? '' : String(channel);
      channel = source.value === '' ? null : Number(source.value);
      tools.append(label(options.filterByChannel ? '筛选渠道模型' : '拉取来源（不筛选现有全局目录）', source));
    }
    const enrich = input('checkbox');
    enrich.checked = true;
    const enrichLabel = node('label', 'mui-check');
    enrichLabel.append(enrich, document.createTextNode('补全 models.dev 参数'));
    const fetchButton = button('拉取模型', fetchRows);
    fetchButton.disabled = !options.fetchModels || (!!options.channels && channel === null);
    if (options.fetchModels) tools.append(enrichLabel, fetchButton);
    const search = input('search', '搜索原始模型 ID');
    search.setAttribute('aria-label', '搜索模型');
    const only = input('checkbox');
    const onlyLabel = node('label', 'mui-check');
    onlyLabel.append(only, document.createTextNode('只看已选'));
    const selectionTools = node('div', 'mui-tools');
    const count = node('span', 'mui-summary');
    const list = node('div');
    function visible() {
      const query = search.value.toLocaleLowerCase();
      return [...known.values()].filter(record => (!group||group.value==='all'||(group.value==='mapping'?record.kind==='alias':record.kind!=='alias')) && (!options.filterByChannel || channel===null || record.origins?.some(origin=>origin.channel===channel)) && (!only.checked || selected.has(record.id)) && [record.id,...(record.concreteTargets||[])].some(id=>id.toLocaleLowerCase().includes(query)));
    }
    function render() {
      renderList(list, {records: visible(), selected, selectionMode:options.selectionMode, onToggle: ()=>only.checked?render():updateSelection(), expanded,selectOnEdit:!!options.editParameters,
        emptyText:options.emptyText,
        editScope:options.editScope || (options.editParameters?'参数仅暂存到当前映射 · 不修改渠道原模型':'参数修改仅进入草稿 · 保存后生效'),
        onParameterChange: options.editParameters ? (record,patch)=>{
          const previous=known.get(record.id);
          const metadata=patchedMetadata(previous,patch);
          const metadata_sources={...previous.metadata_sources};
          for(const [key,value] of Object.entries(patch))metadata_sources[key]=value===undefined?previous.inherited_metadata_sources?.[key]:'manual';
          record.metadata_sources=metadata_sources;
          known.set(record.id,{...previous,originalMetadata:previous.originalMetadata??previous.metadata,metadata,metadata_sources});parameterChanges.set(record.id,{...(parameterChanges.get(record.id)||{}),...patch});
        } : undefined,
        autoLabel:'获取参数',busyIds:parameterBusy,onAuto:options.fetchParameters?fetchParameters:undefined,
        onResolve:options.fetchParameters?resolveParameterCandidate:undefined});
      updateSelection();
    }
    function applyParameters(id,metadata,replace=false){
      const record=known.get(id),patch=Object.fromEntries(Object.entries(metadata).filter(([key])=>replace||record.metadata?.[key]===undefined));
      const next={...record,originalMetadata:record.originalMetadata??record.metadata,metadata:{...record.metadata,...patch},
        metadata_sources:{...record.metadata_sources,...Object.fromEntries(Object.keys(patch).map(key=>[key,'models.dev']))},candidates:[]};
      next.completion=missingFields(next.metadata).length?'部分补全，应用选择后暂存':'参数完整，应用选择后暂存';known.set(id,next);
      if(options.editParameters&&record.selectable!==false){if(single)selected.clear();selected.add(id)}
      parameterChanges.set(id,{...parameterChanges.get(id),...patch});
    }
    async function fetchParameters(record){
      if(parameterBusy.has(record.id))return;
      known.get(record.id).candidates=[];known.get(record.id).completion='正在按目标模型获取参数';
      parameterBusy.add(record.id);parameterRequests.delete(record.id);render();
      try{
        const data=await options.fetchParameters(record,view.signal);
        if(!view.active)return;
        if(!data.matched){known.get(record.id).completion='未完全匹配目标，保留现有参数';return}
        if(data.conflict){
          parameterRequests.set(record.id,{groups:data.groups,chosen:new Map(),replace:false});
          const current=known.get(record.id);current.completion='待确认：选择各目标候选参数';
          current.candidates=data.groups.filter(group=>group.conflict).flatMap(group=>group.candidates.map(candidate=>({...candidate,groupKey:group.key,provider:group.channel+' · '+group.model+' · '+candidate.provider})));
        }else applyParameters(record.id,data.metadata||{});
      }catch(error){if(view.active)known.get(record.id).completion='获取失败：'+error.message}
      finally{parameterBusy.delete(record.id);if(view.active)render()}
    }
    function resolveParameterCandidate(record,candidate,replace){
      const pending=parameterRequests.get(record.id);if(!pending)return;
      if(replace&&!confirm('确认使用候选结果替换已有参数？'))return;
      pending.chosen.set(candidate.groupKey,candidate.metadata);pending.replace||=replace;
      known.get(record.id).candidates=known.get(record.id).candidates.filter(item=>item.groupKey!==candidate.groupKey);
      if(pending.groups.every(group=>!group.conflict||pending.chosen.has(group.key))){
        applyParameters(record.id,intersection(pending.groups.map(group=>pending.chosen.get(group.key)||group.metadata)),pending.replace);parameterRequests.delete(record.id);
      }
      render();
    }
    function updateSelection(){count.textContent='已选 '+selected.size+' / 匹配 '+known.size;apply.disabled=parameterBusy.size>0||(!options.allowEmpty&&selected.size===0);apply.title=parameterBusy.size?'正在获取参数，请等待或取消':''}
    if(single)selectionTools.append(count);
    else selectionTools.append(button('全选当前结果', () => { for (const record of visible()) if(record.selectable!==false)selected.add(record.id); render(); }),
      button('取消当前结果', () => { for (const record of visible()) selected.delete(record.id); render(); }), onlyLabel, count);
    const apply = button(options.applyLabel || '应用选择', () => {
      const selections = [];
      for (const [scope, snapshot] of snapshots) {
        const ids = [...new Set(snapshot.models.map(record => record.id).filter(id => selected.has(id)))];
        if (ids.length) selections.push({channel: scope, preview: snapshot.preview, models: ids, mode: 'merge'});
      }
      view.finish({records: [...selected].map(id => known.get(id)), selections, parameterChanges:Object.fromEntries([...parameterChanges].filter(([id])=>selected.has(id)))});
    }, 'mui-primary');
    view.footer.append(button('取消', () => view.finish(null)), apply);
    view.body.append(tools, label('搜索模型', search), selectionTools, list);
    list.className='mui-results';view.dialog.classList.add('mui-picker');if(options.context)view.body.prepend(node('div','mui-context',options.context));
    if(options.editParameters)view.body.insertBefore(node('p','mui-hint',single?'单选一个真实模型，将整套参数赋予当前别名；不改变目标规则、渠道或路由筛选，不修改源模型。应用后仍需保存映射。':'设置或获取参数后自动勾选该模型；应用仅暂存到当前映射，不修改渠道原始模型。'),selectionTools);
    search.addEventListener('input', render);
    only.addEventListener('change', render);
    if (source) source.addEventListener('change', () => {
      channel = source.value === '' ? null : Number(source.value);
      ++fetchVersion;
      if (fetchController) fetchController.abort();
      fetchButton.disabled = !options.fetchModels || channel === null;
      fetchButton.textContent = '拉取模型';
      view.status.textContent = '';
      if(options.filterByChannel)render();
    });
    view.signal.addEventListener('abort', () => { ++fetchVersion; if (fetchController) fetchController.abort(); });
    async function fetchRows() {
      if (!options.fetchModels || (options.channels && channel === null)) return;
      const version = ++fetchVersion, scope = channel;
      if (fetchController) fetchController.abort();
      fetchController = new AbortController();
      fetchButton.textContent = '重新拉取（替换本次预览）';
      view.status.textContent = '正在拉取，结果仅暂存；应用后才导入。';
      try {
        const data = await options.fetchModels({channel: scope, enrich: enrich.checked, signal: fetchController.signal});
        if (!view.active || version !== fetchVersion) return;
        const models = (data.models || []).filter(record => typeof record.id === 'string');
        snapshots.set(scope, {preview: data.preview, models});
        for (const record of models) known.set(record.id, {...known.get(record.id), ...record});
        const warnings = (data.warnings || []).map(warning => typeof warning === 'string' ? warning : JSON.stringify(warning));
        view.status.textContent = '已拉取 ' + models.length + ' 个模型；新模型未自动勾选。' + (warnings.length ? '\n警告：' + warnings.join('\n') : '');
        render();
      } catch (error) {
        if (view.active && version === fetchVersion) view.status.textContent = '拉取失败：' + error.message;
      }
    }
    render();
    if (options.autoFetch && options.fetchModels && (!options.channels || channel !== null)) fetchRows();
    return view.promise;
  }
  function format(value) {
    if (value === undefined) return '未识别';
    if (Array.isArray(value)) return value.length ? value.map(item => modalityLabels[item] || '未识别').join(' · ') : '不支持任何类型';
    if (typeof value === 'boolean') return value ? '支持' : '不支持';
    return tokens(value) + '（' + value.toLocaleString('en-US') + ' tokens）';
  }
  function describe(metadata) {
    const dl = node('dl', 'mui-details');
    const safe = canonical(metadata);
    for (const [key, title] of Object.entries(fields)) dl.append(node('dt', '', title), node('dd', '', format(safe[key])));
    return dl;
  }
  function provenanceInfo(record){
    const info=node('details','mui-provenance'),dl=node('dl','mui-details');info.append(node('summary','','参数来源'));
    for(const [key,title] of Object.entries(fields))dl.append(node('dt','',title),node('dd','',format(record.metadata?.[key])+' · '+(record.metadata?.[key]===undefined?'未识别':({'upstream':'上游实报','models.dev':'目录参考','manual':'手动设置'}[record.metadata_sources?.[key]]||'未识别'))));
    info.append(dl);return info;
  }
  async function edit(options = {}) {
    const view = modal(options.model || '添加自定义模型');
    const form = node('form', 'mui-editor');
    const id = input('text', '原始模型 ID');
    id.value = options.model || '';
    id.required = true;
    id.maxLength = 512;
    id.readOnly = !options.editableId;
    const parameters = parameterForm({}, () => { revision++; }, options.editScope || '参数修改仅进入草稿 · 保存后生效');
    const draft = parameters.element;
    const info = node('details', 'mui-info');
    const candidates = node('div', 'mui-candidates');
    const catalogStatus = node('p', 'mui-hint');
    const queryButton = button(options.lookupMetadata ? '从已选模型获取参数' : '按名称自动获取', queryCatalog);
    if(options.parameterChoices){
      queryButton.hidden=true;
      const choose=button('选择已有模型参数',async()=>{
        const result=await pick({title:'选择参数来源 · 单选',selectionMode:'single',applyLabel:'赋予参数',records:options.parameterChoices.map(choice=>({id:choice.label,metadata:choice.metadata}))});
        if(!result||!view.active||saving)return;
        fill(canonical(result.records[0].metadata));revision++;view.status.textContent='已按单个来源填入完整参数，应用后随映射保存。';
      });
      draft.prepend(choose);
    }
    const readButton = button('重新读取参数', loadRecord);
    readButton.hidden = options.record !== undefined || !options.model;
    const readTools = node('div', 'mui-tools'); readTools.append(readButton, queryButton);
    form.append(label('模型名称', id), readTools, node('p', 'mui-hint', options.lookupMetadata ? '参数来自当前已选目标模型：容量取最小值，能力取共同支持项。修改先暂存，保存映射后生效。' : '按名称获取参数只填入当前表单，点击保存或应用后生效。留空或选择未识别可重新使用自动参数。'), catalogStatus, candidates, draft, info);
    view.body.append(form);
    let revision = 0, readVersion = 0, catalogVersion = 0, saving = false, record = options.record;
    let initial = canonical(record?.metadata), original = canonical(record?.override);
    let loaded = options.record !== undefined || !options.model, loading = false;
    let readController, catalogController;
    function modelName() {
      const value = options.editableId ? id.value.trim() : id.value;
      if (!value.trim() || value.length > 512) throw new Error('模型 ID 必填，最长 512 个字符');
      return value;
    }
    function bodyFor(model) {
      const body = {model};
      if(options.role)body.role=options.role;
      if (options.channel !== undefined && options.channel !== null) body.channel = options.channel;
      return body;
    }
    function fill(metadata) { parameters.fill(metadata); }
    function capture() { return parameters.capture(); }
    function showInfo() {
      info.replaceChildren(node('summary', '', '查看来源与渠道差异'), node('h3', '', '当前生效'), describe(record?.metadata), node('h3', '', '手动设置'), describe(record?.override));
      for (const source of record?.upstreams || []) info.append(node('h3', '', '上游 · ' + (source.channel ?? '') + ' / ' + (source.model ?? '')), describe(source.metadata));
      if (!record?.upstreams?.length) info.append(node('p', 'mui-hint', '暂无已知上游来源'));
    }
    async function loadRecord() {
      const version = ++readVersion;
      const beforeRead = {...initial};
      loading = true; saveButton.disabled = true;
      if (readController) readController.abort();
      readController = new AbortController();
      let model;
      try {
        model = modelName();
        const params = new URLSearchParams(bodyFor(model));
        view.status.textContent = '读取参数中...';
        const data = await api('/admin/api/model-metadata?' + params, {signal: readController.signal});
        if (!view.active || version !== readVersion || model !== modelName()) return;
        const current = capture();
        record = (data.models || []).find(item => item.id === model) || (data.metadata ? data : {metadata: {}, override: {}});
        initial = canonical(record.metadata); original = canonical(record.override);
        if (revision === 0) fill(initial);
        else {
          // Rebase only untouched fields when the first server read finishes late.
          const merged = {...initial};
          for (const key of Object.keys(fields)) if (fingerprint({[key]: current[key]}) !== fingerprint({[key]: beforeRead[key]})) {
            if (current[key] === undefined) delete merged[key]; else merged[key] = current[key];
          }
          fill(merged);
        }
        showInfo();
        loaded = true;
        view.status.textContent = revision === 0 ? '参数已读取' : '参数已读取，保留未保存草稿';
      } catch (error) { if (view.active && version === readVersion) view.status.textContent = '读取失败：' + error.message; }
      finally {
        if (view.active && version === readVersion) { loading = false; saveButton.disabled = saving || !loaded; }
      }
    }
    async function queryCatalog() {
      if (options.lookupMetadata) {
        try {
          const metadata = await options.lookupMetadata();
          if (!view.active || saving) return;
          fill(canonical(metadata)); revision++;
          view.status.textContent = '已从当前选中的目标模型汇总参数，保存映射后生效。';
        } catch (error) { if (view.active) view.status.textContent = error.message; }
        return;
      }
      const version = ++catalogVersion;
      const startedRevision = revision;
      if (catalogController) catalogController.abort();
      catalogController = new AbortController();
      candidates.replaceChildren();
      let model;
      try {
        model = modelName(); catalogStatus.textContent = '正在查询 models.dev...';
        const data = await api('/admin/api/model-catalog', {method: 'POST', body: JSON.stringify(bodyFor(model)), signal: catalogController.signal});
        if (!view.active || version !== catalogVersion || model !== modelName()) return;
        const rows = data.candidates || [];
        const unique = new Set(rows.map(candidate => fingerprint(candidate.metadata)));
        function applyCandidate(candidate) {
          if (!view.active || saving || version !== catalogVersion || model !== modelName()) return;
          try { fill({...capture(), ...canonical(candidate.metadata)}); revision++; view.status.textContent = '参数已填入，请核对后保存或应用。'; candidates.replaceChildren(); }
          catch (error) { view.status.textContent = error.message; }
        }
        if (rows.length && unique.size === 1 && revision === startedRevision) {
          applyCandidate(rows[0]); catalogStatus.textContent = '已按名称获取参数。'; return;
        }
        catalogStatus.textContent = rows.length ? (revision !== startedRevision ? '获取期间表单已修改，请选择要填入的结果。' : '找到不同参数，请选择一项填入。') : '未找到匹配的参数';
        for (const candidate of data.candidates || []) {
          const card = node('section', 'mui-candidate');
          card.append(node('strong', '', (candidate.provider ?? '') + ' / ' + (candidate.id ?? '')));
          if (candidate.upstream_model) card.append(node('p', 'mui-hint', '映射目标：' + candidate.upstream_model));
          card.append(describe(candidate.metadata), button('填入这些参数', () => applyCandidate(candidate)));
          candidates.append(card);
        }
      } catch (error) { if (view.active && version === catalogVersion) catalogStatus.textContent = '联网查询失败：' + error.message; }
    }
    const saveLabel = options.saveLabel || (options.onSave ? '应用设置' : '保存设置');
    const saveButton = button(saveLabel, () => persist(false), 'mui-primary');
    const resetButton = button('恢复自动参数', () => persist(true));
    view.footer.append(button('取消', () => view.finish(null)), resetButton, saveButton);
    function setSaving(value) {
      saving = value;
      saveButton.disabled = value || loading || !loaded; resetButton.disabled = value;
      form.inert = value;
      saveButton.textContent = value ? '保存中...' : saveLabel;
    }
    async function persist(reset) {
      if (saving) return;
      if (!reset && (loading || !loaded)) { view.status.textContent = '请先读取当前参数，再保存设置。'; return; }
      try {
        if (!reset && !form.reportValidity()) return;
        const model = modelName(), metadata = reset ? {} : {...original};
        if (!reset) {
          const current = capture();
          for (const key of Object.keys(fields)) {
            if (fingerprint({[key]: current[key]}) === fingerprint({[key]: initial[key]})) continue;
            if (current[key] === undefined) delete metadata[key]; else metadata[key] = current[key];
          }
        }
        ++readVersion; ++catalogVersion;
        if (readController) readController.abort();
        if (catalogController) catalogController.abort();
        setSaving(true); view.status.textContent = reset ? '正在恢复自动参数...' : '正在保存...';
        if (options.onSave) await options.onSave(metadata, model);
        else await api('/admin/api/model-metadata', {method: 'PUT', body: JSON.stringify({...bodyFor(model), metadata}), signal: view.signal});
        if (view.active) view.finish({model, metadata});
      } catch (error) { if (view.active) view.status.textContent = '保存失败：' + error.message; }
      finally { if (view.active) setSaving(false); }
    }
    form.addEventListener('submit', event => { event.preventDefault(); persist(false); });
    form.addEventListener('input', () => { revision++; });
    id.addEventListener('input', () => {
      ++readVersion; ++catalogVersion;
      if (readController) readController.abort();
      if (catalogController) catalogController.abort();
      candidates.replaceChildren(); catalogStatus.textContent = '';
      loading = false; loaded = true; saveButton.disabled = saving;
      view.dialog.querySelector('h2').textContent = id.value || '添加自定义模型';
    });
    view.signal.addEventListener('abort', () => {
      ++readVersion; ++catalogVersion;
      if (readController) readController.abort();
      if (catalogController) catalogController.abort();
    });
    fill(initial); showInfo();
    if (options.record === undefined && options.model) loadRecord();
    return view.promise;
  }
  async function autoConfigure({model, channel} = {}) {
    const url = '/admin/api/models/auto-configure';
    const body = {model};
    if (channel !== undefined && channel !== null) body.channel = channel;
    const data = await api(url, {method: 'POST', body: JSON.stringify(body)});
    if (data.status === 'saved') return true;
    if (data.status !== 'review' || !data.preview) throw new Error('自动配置响应缺少确认信息');
    const view = modal(model);
    const choices = node('div', 'mui-candidates');
    const differences = node('div', 'mui-review');
    const candidates = data.candidates || [];
    const ambiguous = new Set(candidates.map(candidate => fingerprint(candidate.metadata))).size > 1;
    let chosen, pending = false, failure;
    view.body.append(node('p', 'mui-hint', '请核对将应用的参数。共享默认参数会用于所有同名模型；渠道的自定义设置始终保留。'), choices, differences);
    function showDifferences() {
      differences.replaceChildren();
      const recommendation = chosen === undefined ? data.metadata : candidates[chosen].metadata;
      differences.append(node('h3', '', '建议参数'), describe(recommendation));
      for (const conflict of data.conflicts || []) {
        const section = node('section', 'mui-candidate');
        section.append(node('h3', '', conflict.scope === 'channel' ? '渠道 · ' + (conflict.name ?? conflict.channel ?? '') + '（保留当前设置）' : '共享默认参数（确认后更新）'));
        const dl = node('dl', 'mui-details');
        const current = canonical(conflict.current), proposed = canonical(chosen === undefined ? conflict.proposed : recommendation);
        const changedFields = chosen === undefined ? conflict.fields || [] : Object.keys(proposed).filter(key =>
          Object.hasOwn(current, key) && fingerprint({[key]: current[key]}) !== fingerprint({[key]: proposed[key]}));
        for (const key of changedFields) {
          if (!fields[key]) continue;
          dl.append(node('dt', '', fields[key]), node('dd', '', format(current[key]) + ' → ' + format(proposed[key]) + (conflict.scope === 'channel' ? '（该渠道仍使用当前值）' : '')));
        }
        if (!dl.childNodes.length) section.append(node('p', 'mui-hint', '这些参数无需更改。'));
        section.append(dl); differences.append(section);
      }
    }
    const confirm = button('确认应用', async () => {
      if (pending || (ambiguous && chosen === undefined)) return;
      pending = true; confirm.disabled = true; choices.inert = true;
      try {
        const payload = {preview: data.preview, confirm: true};
        if (chosen !== undefined) payload.candidate = chosen;
        const result = await api(url, {method: 'POST', body: JSON.stringify(payload), signal: view.signal});
        if (result.status !== 'saved') throw new Error('服务未确认保存，请重新获取参数');
        if (view.active) view.finish(true);
      } catch (error) {
        if (!view.active) return;
        if (error.status === 409) {
          view.status.textContent = '参数预览已过期或配置已改变，请重新获取。' + error.message;
          refreshButton.hidden = false;
        } else { failure = error; view.finish(false); }
      } finally {
        pending = false;
        if (view.active) { confirm.disabled = refreshButton.hidden === false || (ambiguous && chosen === undefined); choices.inert = false; }
      }
    }, 'mui-primary');
    const refreshButton = button('重新获取', () => view.finish('refresh'));
    refreshButton.hidden = true;
    if (ambiguous) {
      choices.append(node('p', 'mui-hint', '找到多组不同参数，请先选择一项。'));
      candidates.forEach((candidate, index) => {
        const card = node('section', 'mui-candidate');
        const choose = button('选择此参数', () => {
          chosen = index;
          for (const item of choices.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === choose));
          confirm.disabled = !refreshButton.hidden; showDifferences();
        });
        card.append(node('strong', '', (candidate.provider ?? '') + ' / ' + (candidate.id ?? '')), describe(candidate.metadata), choose);
        choices.append(card);
      });
    }
    confirm.disabled = ambiguous;
    view.footer.append(button('取消', () => view.finish(false)), refreshButton, confirm);
    showDifferences();
    const result = await view.promise;
    if (failure) throw failure;
    if (result === 'refresh') return autoConfigure({model, channel});
    return result === true;
  }
  window.ModelUI = {api, canonical, summary, renderList, pick, edit, autoConfigure, intersection, missingFields, matchesTarget};
}());
