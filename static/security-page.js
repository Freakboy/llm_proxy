const initialData = JSON.parse(document.getElementById('initial-data').textContent);
const $ = id => document.getElementById(id);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  }[char]));
}

function notice(text, error = false) {
  $('notice').textContent = (error ? '× ' : '✓ ') + text;
  $('notice').className = 'feedback ' + (error ? 'error' : 'success');
}

async function api(url, options = {}) {
  const response = await fetch(url, {headers: {'Content-Type': 'application/json'}, ...options});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

async function load(initial = null) {
  try {
    const data = await (initial ?? api('/admin/api/security/keys'));
    $('keys').innerHTML = data.keys.map((key, index) => `
      <div class="key">
        <div><b>${esc(key.name)}</b><small>${esc(key.prefix)}… · ${esc(key.createdAt || '')}</small></div>
        <button class="danger" onclick="removeKey(${index})">删除</button>
      </div>`).join('') || '<div class="empty">未配置 Key，当前接口和 Admin 处于开放状态</div>';
    notice(data.enabled ? '鉴权已启用' : '鉴权未启用');
    return true;
  } catch (error) {
    notice(error.message, true);
    return false;
  }
}

function generateKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  $('key').value = 'llmp_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  notice('已生成随机 Key，尚未保存；请先保存明文再添加');
}

async function addKey(event) {
  event.preventDefault();
  try {
    await api('/admin/api/security/keys', {
      method: 'POST', body: JSON.stringify({name: $('name').value, key: $('key').value})
    });
    $('keyForm').reset();
    if (await load()) notice('Key 已添加。请保存好明文，系统不会再次显示');
  } catch (error) {
    notice(error.message, true);
  }
}

async function removeKey(index) {
  if (!confirm('删除这把 Key？使用它的 API 客户端和登录会立即失效。')) return;
  try {
    await api(`/admin/api/security/keys/${index}`, {method: 'DELETE'});
    await load();
  } catch (error) {
    notice(error.message, true);
  }
}

$('keyForm').addEventListener('submit', addKey);
load(initialData);
