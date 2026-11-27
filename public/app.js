const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const tabs = ['Console', 'Files', 'Variables', 'Startup', 'Deployments', 'Backups', 'Usage'];
const names = {
  node: 'Node.js', python: 'Python', hybrid: 'Node.js + Python',
  sentry: 'Sentry · Node.js', xr: 'XR · Node.js + Python',
};
const state = {
  panel: null, instance: null, tab: 'Console', files: [], folder: '', editor: null,
  logs: [], logType: 'runtime', paused: false, status: null, sequence: 0,
};

function toast(message, problem = false) {
  const box = $('toast');
  box.textContent = message;
  box.className = problem ? 'toast problem' : 'toast';
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { box.hidden = true; }, problem ? 7500 : 4100);
}

async function api(path, data, method = data === undefined ? 'GET' : 'POST') {
  const response = await fetch('/api' + path, {
    method, headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'X-Panel-Action': '1' },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') showLogin();
    throw new Error(result.error || 'The panel could not finish that request.');
  }
  return result;
}

const botPath = (instance, action = '') => '/instances/' + instance.id + (action ? '/' + action : '');
const currentCall = (action, data, method) => api(botPath(state.instance, action), data, method);

function handle(button, action) {
  if (!button) return;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    try { await action(); }
    catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  });
}

function onSubmit(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submitter = event.submitter || form.querySelector('button[type=submit]');
    if (submitter?.disabled) return;
    if (submitter) submitter.disabled = true;
    try { await action(new FormData(form), submitter); }
    catch (error) { toast(error.message, true); }
    finally { if (submitter) submitter.disabled = false; }
  });
}

function ask({ title, detail = '', label = '', value = '', confirm = 'Continue' }) {
  return new Promise(resolve => {
    const dialog = $('prompt');
    const field = $('prompt-value');
    $('prompt-title').textContent = title;
    $('prompt-detail').textContent = detail;
    $('prompt-detail').hidden = !detail;
    $('prompt-label').textContent = label;
    $('prompt-label').hidden = !label;
    field.value = value;
    field.hidden = !label;
    field.required = Boolean(label);
    $('prompt-confirm').textContent = confirm;
    $('prompt-form').onsubmit = event => {
      event.preventDefault();
      const answer = label ? field.value : true;
      dialog.close('submit');
      resolve(answer);
    };
    $('prompt-cancel').onclick = () => dialog.close();
    dialog.addEventListener('close', () => resolve(null), { once: true });
    dialog.showModal();
    if (label) { field.focus(); field.select(); }
  });
}

function showLogin() {
  state.panel = null;
  state.instance = null;
  $('app').hidden = true;
  $('login').hidden = false;
  $('page').replaceChildren();
  $('instance-nav').replaceChildren();
}

async function loadPanel() {
  state.panel = await api('/panel');
  $('login').hidden = true;
  $('app').hidden = false;
  const route = new URLSearchParams(location.hash.slice(1));
  const id = route.get('bot');
  const instance = state.panel.instances.find(row => row.id === id);
  const tab = route.get('tab') || 'Console';
  navigate(instance ?? null, tab, false);
}

function updateInstance(instance) {
  const index = state.panel.instances.findIndex(row => row.id === instance.id);
  if (index === -1) state.panel.instances.push(instance);
  else state.panel.instances[index] = instance;
  if (state.instance?.id === instance.id) state.instance = instance;
  navigation();
}

function tabHash(instance, tab) {
  if (!instance) return location.pathname + location.search;
  return '#bot=' + encodeURIComponent(instance.id) + '&tab=' + encodeURIComponent(tab);
}

function canLeave() {
  return !state.editor?.dirty || window.confirm('Discard the unsaved changes in this editor?');
}

function navigate(instance, requested = 'Console', check = true) {
  if (check && !canLeave()) return false;
  state.instance = instance;
  state.tab = tabs.includes(requested) ? requested : 'Console';
  state.sequence += 1;
  state.editor = null;
  state.files = [];
  state.folder = '';
  state.status = null;
  state.logs = [];
  state.logType = 'runtime';
  state.paused = false;
  history.replaceState(null, '', tabHash(instance, state.tab));
  navigation();
  render();
  return true;
}

function navigation() {
  const { instances, northflankConfigured } = state.panel;
  $('all-instances').classList.toggle('selected', !state.instance);
  $('instance-nav').innerHTML = instances.map(bot => `
    <button class="nav-link ${bot.id === state.instance?.id ? 'selected' : ''}" data-bot="${esc(bot.id)}" type="button">
      <span class="bot-icon" aria-hidden="true">${esc(bot.name.slice(0, 1).toUpperCase())}</span><span>${esc(bot.name)}</span>
    </button>`).join('');
  $('instance-nav').querySelectorAll('[data-bot]').forEach(button => {
    button.onclick = () => navigate(instances.find(row => row.id === button.dataset.bot));
  });
  $('instance-picker').hidden = !instances.length;
  $('instance-picker').innerHTML = '<option value="">Instances</option>' + instances.map(bot =>
    `<option value="${esc(bot.id)}" ${bot.id === state.instance?.id ? 'selected' : ''}>${esc(bot.name)}</option>`).join('');
  $('breadcrumb').textContent = state.instance ? 'Instances / ' + state.instance.name : 'Instances';
  $('northflank-state').classList.toggle('connected', northflankConfigured);
  $('northflank-state').lastElementChild.textContent = northflankConfigured ? 'Northflank configured' : 'Northflank setup required';
}

function badge(status) {
  status ||= 'Unknown';
  const theme = ['SUCCESS','BUILD_SUCCESS','Connected','Synced'].includes(status) ? 'good'
    : ['FAILED','FAILURE','BUILD_FAILED','CRASHED','UPLOAD_FAILED','UNCONFIRMED','Connection error','Sync error'].includes(status) ? 'bad'
    : ['INITIALIZING','QUEUED','PENDING','STARTING','CLONING','BUILDING','UPLOADING','DEPLOYING','WAITING','IN_PROGRESS','SUBMITTED'].includes(status) ? 'warn' : '';
  const displayed = {
    SUCCESS: 'Running', REMOVED: 'Stopped', CRASHED: 'Crashed', UPLOAD_FAILED: 'Upload failed',
    BACKUP: 'Source backup', SUBMITTED: 'Queued', UNCONFIRMED: 'Check Northflank',
    INITIALIZING: 'Initializing',
  }[status] || (status === status?.toUpperCase() ? status.toLowerCase().replace(/^./, character => character.toUpperCase()) : status);
  return `<span class="pill ${theme}"><span class="status-dot"></span>${esc(displayed || 'Unknown')}</span>`;
}

function stamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function size(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

async function newInstance() {
  const name = await ask({ title: 'Add an instance', label: 'Bot name', confirm: 'Create instance' });
  if (!name) return;
  const { instance } = await api('/instances', { name });
  updateInstance(instance);
  navigate(instance, 'Files', false);
}

function renderHome() {
  const { instances, northflankConfigured } = state.panel;
  $('page').innerHTML = `
    <div class="page-title"><div><h1>Instances</h1><p>${instances.length} ${instances.length === 1 ? 'bot instance' : 'bot instances'}</p></div>
      <button class="primary" id="new-bot" type="button">＋ Add instance</button></div>
    ${!northflankConfigured ? '<div class="alert">Set PANEL_NORTHFLANK_TOKEN and PANEL_NORTHFLANK_PROJECT_ID in the panel service Variables to connect deployments.</div>' : ''}
    ${!instances.length ? `<section class="empty"><span class="bot-icon large" aria-hidden="true">&gt;_</span><h2>Add your first bot</h2>
      <p class="muted">Import a Python or Node.js ZIP, or create the project files in the panel.</p>
      <button id="first-bot" class="primary" type="button">Add instance</button></section>` : `
      <div class="grid">${instances.map(bot => `<article class="instance-card">
        <div class="instance-identity"><span class="bot-icon large" aria-hidden="true">${esc(bot.name.slice(0, 2).toUpperCase())}</span>
          <div><h2>${esc(bot.name)}</h2><small>${esc(names[bot.options.runtime])}</small></div></div>
        <div class="actions"><span id="card-${esc(bot.id)}">${badge(bot.serviceId ? 'Linked' : 'Draft')}</span>
          <button type="button" data-open="${esc(bot.id)}">Open <span aria-hidden="true">↗</span></button></div>
      </article>`).join('')}</div>`}`;
  handle($('new-bot'), newInstance);
  handle($('first-bot'), newInstance);
  $('page').querySelectorAll('[data-open]').forEach(button => {
    button.onclick = () => navigate(instances.find(bot => bot.id === button.dataset.open));
  });
  if (northflankConfigured) {
    for (const bot of instances.filter(row => row.serviceId).slice(0, 12)) {
      api(botPath(bot, 'status')).then(reply => {
        const target = $('card-' + bot.id);
        if (target) target.innerHTML = badge(reply.status);
      }).catch(() => {});
    }
  }
}

function render() {
  if (!state.instance) return renderHome();
  const bot = state.instance;
  $('page').innerHTML = `
    <section class="instance-title">
      <div class="instance-identity"><span class="bot-icon large" aria-hidden="true">${esc(bot.name.slice(0, 2).toUpperCase())}</span>
        <div><h1>${esc(bot.name)}</h1><p>${esc(names[bot.options.runtime])} <span aria-hidden="true">·</span>
          <span id="bot-status">${badge(bot.serviceId ? 'Linked' : 'Draft')}</span></p></div></div>
      <div class="actions"><button id="power-start" type="button">▷ Start</button>
        <button id="power-stop" type="button">□ Stop</button><button id="power-restart" type="button">↻ Restart</button>
        <button class="primary" id="deploy" type="button">Deploy Changes</button></div>
    </section>
    <nav class="tabs" aria-label="Instance sections" role="tablist">${tabs.map(tab =>
      `<button type="button" class="tab" role="tab" aria-controls="view" aria-selected="${state.tab === tab}" data-tab="${tab}">${tab}</button>`).join('')}</nav>
    <div id="instance-message" class="alert" hidden></div>
    <section id="view" role="tabpanel" aria-label="${esc(state.tab)}"></section>`;
  $('page').querySelectorAll('[data-tab]').forEach(button => {
    button.onclick = () => { if (state.tab !== button.dataset.tab) navigate(state.instance, button.dataset.tab); };
  });
  for (const action of ['start', 'stop', 'restart']) {
    handle($('power-' + action), async () => {
      await currentCall('power', { action });
      toast(action === 'stop' ? 'Stop requested.' : action === 'start' ? 'Start requested.' : 'Restart requested.');
      await refreshStatus(true);
    });
  }
  handle($('deploy'), async () => {
    if (state.editor?.dirty) throw new Error('Save your file edits before deploying.');
    if (!state.instance.serviceId) {
      navigate(state.instance, 'Startup');
      throw new Error('Link a Northflank combined service first.');
    }
    await currentCall('deploy', {});
    toast('Uploading the saved draft to Northflank.');
    navigate(state.instance, 'Deployments');
  });
  const sections = {
    Console: renderConsole, Files: renderFiles, Variables: renderVariables, Startup: renderStartup,
    Deployments: renderDeployments, Backups: renderBackups, Usage: renderUsage,
  };
  sections[state.tab]();
  refreshStatus(true);
}

async function refreshStatus(force = false) {
  if (!state.instance || document.hidden && !force || state.statusBusy) return;
  const sequence = state.sequence;
  const bot = state.instance;
  state.statusBusy = true;
  try {
    const result = await api(botPath(bot, 'status'));
    if (state.sequence !== sequence) return;
    state.status = result;
    const target = $('bot-status');
    if (target) target.innerHTML = badge(result.status);
    if ($('runtime-state')) $('runtime-state').textContent = result.active
      ? (result.active.status === 'SLEEPING' ? 'Sleeping' : 'Running')
      : (result.uploading ? 'Uploading' : result.status);
    const alert = $('instance-message');
    const warning = result.message || (!bot.serviceId ? 'Link an empty Northflank combined service under Startup to deploy this bot.' : '');
    if (alert) { alert.textContent = warning; alert.hidden = !warning; }
  } catch (error) {
    if (force && state.sequence === sequence) toast(error.message, true);
  } finally { state.statusBusy = false; }
}

function renderConsole() {
  $('view').innerHTML = `
    <div class="status-cards"><div><small>Northflank service</small><strong id="runtime-state">—</strong></div>
      <div><small>Discord connection</small><strong id="discord-state">Awaiting log</strong></div>
      <div><small>Slash commands</small><strong id="slash-state">Awaiting log</strong></div></div>
    <section class="panel console">
      <div class="console-tools"><div class="actions">
        <select id="log-type" aria-label="Log type"><option value="runtime">Runtime logs</option><option value="build">Build logs</option></select>
        <select id="log-filter" aria-label="Log severity"><option value="">All levels</option><option value="error">Errors</option><option value="warn">Warnings</option></select>
      </div><div class="actions"><button id="pause-logs" type="button">Pause</button><button id="copy-logs" type="button">Copy logs</button></div></div>
      <div id="log-view" class="log-view" role="log" aria-label="Deployment console"><span class="muted">${state.instance.serviceId ? 'Loading logs…' : 'Logs appear after your first Northflank deployment.'}</span></div>
      <div id="log-footer" class="log-footer">${state.instance.serviceId ? 'Refreshes while this tab is open' : 'Connect a Northflank service to view logs'}</div>
    </section>`;
  $('log-type').onchange = () => { state.logType = $('log-type').value; state.logs = []; fetchLogs(true); };
  $('log-filter').onchange = paintLogs;
  $('pause-logs').onclick = () => {
    state.paused = !state.paused;
    $('pause-logs').textContent = state.paused ? 'Resume' : 'Pause';
    if (!state.paused) fetchLogs(true);
  };
  handle($('copy-logs'), async () => {
    if (!state.logs.length) throw new Error('There are no logs to copy yet.');
    const text = state.logs.map(row => [row.timestamp, row.severity, row.message].join(' ')).join('\n');
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(text); toast('Logs copied.'); return; } catch {}
    }
    const blob = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = blob;
    link.download = 'northflank-logs.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(blob), 2000);
  });
  fetchLogs(true);
}

function paintLogs() {
  const target = $('log-view');
  if (!target) return;
  const filter = $('log-filter').value;
  const visible = state.logs.filter(row => !filter || String(row.severity).toLowerCase().includes(filter));
  const autoscroll = target.scrollHeight - target.scrollTop - target.clientHeight < 45;
  target.innerHTML = visible.length ? visible.map(row => {
    const level = String(row.severity || 'info').toLowerCase();
    const type = level.includes('error') ? 'is-error' : level.includes('warn') ? 'is-warn' : '';
    const date = new Date(row.timestamp);
    return `<div class="log-line ${type}"><span class="time">${esc(Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString())}</span>
      <span class="level">${esc(level)}</span><span>${esc(row.message)}</span></div>`;
  }).join('') : '<span class="muted">No matching log lines yet.</span>';
  if (autoscroll) target.scrollTop = target.scrollHeight;
  $('log-footer').textContent = 'Showing ' + visible.length + ' log ' + (visible.length === 1 ? 'line' : 'lines');
}

async function fetchLogs(force = false) {
  if (!state.instance?.serviceId || state.tab !== 'Console' || (state.paused || document.hidden) && !force || state.logsBusy) return;
  const sequence = state.sequence;
  const type = state.logType;
  state.logsBusy = true;
  try {
    const reply = await currentCall('logs?type=' + type);
    if (sequence !== state.sequence || type !== state.logType) return;
    state.logs = reply.logs;
    if (reply.readiness) {
      $('discord-state').textContent = reply.readiness.discord;
      $('slash-state').textContent = reply.readiness.slash;
    }
    paintLogs();
  } catch (error) {
    if (sequence === state.sequence && $('log-footer')) $('log-footer').textContent = error.message;
  } finally {
    state.logsBusy = false;
    if (sequence === state.sequence && type !== state.logType) fetchLogs(true);
  }
}

function upload(url, file, update) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api' + url);
    request.setRequestHeader('X-Panel-Action', '1');
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.responseType = 'json';
    request.upload.onprogress = event => { if (event.lengthComputable) update(event.loaded / event.total); };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve(request.response);
      else reject(new Error(request.response?.error || 'Upload failed. Try again on a stable connection.'));
    };
    request.onerror = () => reject(new Error('The upload connection was interrupted.'));
    request.send(file);
  });
}

function renderFiles() {
  $('view').innerHTML = `
    <section class="panel tools-card">
      <div><h2>Project files</h2><p class="note">Changes go live when you deploy the draft.</p></div>
      <div class="actions"><button id="import-zip" type="button">Upload ZIP</button>
        <a class="button" href="/api${botPath(state.instance, 'export')}">Export ZIP</a></div>
      <input id="zip-file" type="file" accept=".zip,application/zip" hidden>
      <div class="progress" id="upload-progress" hidden><span id="upload-label"></span><progress id="upload-bar" max="100" value="0"></progress></div>
    </section>
    <div class="files-grid">
      <section class="panel">
        <div class="actions"><button id="file-up" type="button" title="Parent folder" aria-label="Parent folder">↑</button>
          <button id="file-new" type="button">New file</button><button id="folder-new" type="button">New folder</button>
          <button id="file-upload" type="button">Upload files</button></div>
        <input id="asset-file" type="file" multiple hidden>
        <p class="code note" id="folder-path">/</p>
        <input id="file-search" type="search" aria-label="Filter files" placeholder="Filter files">
        <div id="file-list" class="file-list"><span class="muted">Loading files…</span></div>
      </section>
      <section id="editor" class="panel editor"><span class="muted">Select a file to edit or download.</span></section>
    </div>`;
  $('import-zip').onclick = () => $('zip-file').click();
  $('file-upload').onclick = () => $('asset-file').click();
  $('file-search').oninput = paintFiles;
  $('file-up').onclick = () => {
    state.folder = state.folder.includes('/') ? state.folder.slice(0, state.folder.lastIndexOf('/')) : '';
    paintFiles();
  };
  $('zip-file').onchange = async () => {
    const file = $('zip-file').files[0];
    if (!file) return;
    $('zip-file').value = '';
    if (file.size > state.panel.zipMiB * 1024 * 1024) return toast('The ZIP limit is ' + state.panel.zipMiB + ' MiB.', true);
    if ((state.files.length || state.editor?.dirty) && !await ask({
      title: 'Replace this draft?', detail: 'This imports the ZIP as the new draft. Deployed versions and saved backups stay available.',
      confirm: 'Replace draft',
    })) return;
    const sequence = state.sequence;
    const bot = state.instance;
    try {
      const result = await upload(botPath(bot, 'import'), file, ratio => progress('Uploading ' + file.name, ratio, sequence));
      updateInstance(result.instance);
      if (sequence === state.sequence) {
        state.folder = '';
        state.editor = null;
        $('editor').innerHTML = '<span class="muted">Select a file to edit or download.</span>';
        await fetchFiles();
      }
      toast('Imported ' + result.files + ' files. Detected ' + names[result.instance.options.runtime] +
        (result.omitted || result.sanitized ? ' · filtered ' + (result.omitted + result.sanitized) + ' files.' : '.'));
    } catch (error) { toast(error.message, true); }
    finally { if (sequence === state.sequence) $('upload-progress').hidden = true; }
  };
  $('asset-file').onchange = async () => {
    const uploads = Array.from($('asset-file').files);
    if (!uploads.length) return;
    const sequence = state.sequence;
    const folder = state.folder;
    const bot = state.instance;
    $('asset-file').value = '';
    try {
      for (const file of uploads) {
        const target = folder ? folder + '/' + file.name : file.name;
        await upload(botPath(bot, 'asset?path=' + encodeURIComponent(target)), file,
          ratio => progress('Uploading ' + file.name, ratio, sequence));
      }
      toast('Files uploaded to the draft.');
    } catch (error) { toast(error.message, true); }
    finally {
      if (sequence === state.sequence) { $('upload-progress').hidden = true; await fetchFiles(); }
    }
  };
  handle($('file-new'), async () => {
    if (!canLeave()) return;
    const name = await ask({ title: 'New file', label: 'File name', value: '', confirm: 'Create file' });
    if (!name) return;
    const path = state.folder ? state.folder + '/' + name : name;
    await currentCall('file', { path, content: name.toLowerCase().endsWith('.json') ? '{}\n' : '' }, 'PUT');
    await fetchFiles();
    await openFile(path, true);
  });
  handle($('folder-new'), async () => {
    const name = await ask({ title: 'New folder', label: 'Folder name', confirm: 'Create folder' });
    if (!name) return;
    const path = state.folder ? state.folder + '/' + name : name;
    await currentCall('file-action', { path, action: 'mkdir' });
    await fetchFiles();
  });
  fetchFiles();
}

function progress(label, ratio, sequence) {
  if (state.sequence !== sequence || !$('upload-progress')) return;
  $('upload-progress').hidden = false;
  $('upload-label').textContent = ratio >= 1 ? 'Processing files…' : label + ' · ' + Math.round(ratio * 100) + '%';
  $('upload-bar').value = ratio * 100;
}

async function fetchFiles() {
  const sequence = state.sequence;
  try {
    const { files } = await currentCall('files');
    if (sequence === state.sequence && $('file-list')) { state.files = files; paintFiles(); }
  } catch (error) { if (sequence === state.sequence) toast(error.message, true); }
}

function paintFiles() {
  if (!$('file-list')) return;
  const query = $('file-search').value.toLowerCase().trim();
  const prefix = state.folder ? state.folder + '/' : '';
  const entries = state.files.filter(file => query
    ? file.path.toLowerCase().includes(query)
    : file.path.startsWith(prefix) && !file.path.slice(prefix.length).includes('/'));
  entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path));
  $('folder-path').textContent = '/' + state.folder;
  $('file-up').disabled = !state.folder;
  $('file-list').innerHTML = entries.length ? entries.slice(0, 400).map(file => `
    <button class="file-row ${state.editor?.path === file.path ? 'selected' : ''}" type="button" data-file="${esc(file.path)}">
      <span aria-hidden="true">${file.directory ? '▸' : '·'}</span>
      <span class="file-name" title="${esc(file.path)}">${esc(query ? file.path : file.path.split('/').at(-1))}</span>
      <small>${file.directory ? '' : size(file.size)}</small>
    </button>`).join('') : '<p class="muted">This folder is empty.</p>';
  if (entries.length > 400) $('file-list').insertAdjacentHTML('beforeend', '<p class="note">Use the filter to narrow the list.</p>');
  $('file-list').querySelectorAll('[data-file]').forEach(button => {
    button.onclick = async () => {
      const entry = entries.find(file => file.path === button.dataset.file);
      if (entry.directory) {
        state.folder = entry.path;
        $('file-search').value = '';
        paintFiles();
        if (canLeave()) { state.editor = { path: entry.path, directory: true }; showEditor(); }
      } else await openFile(entry.path);
    };
  });
}

async function openFile(path, force = false) {
  if (!force && !canLeave()) return;
  const sequence = state.sequence;
  try {
    const data = await currentCall('file?path=' + encodeURIComponent(path));
    if (state.sequence !== sequence) return;
    state.editor = { path, ...data };
  } catch (error) {
    if (state.sequence !== sequence) return;
    state.editor = { path, problem: error.message };
  }
  showEditor();
  paintFiles();
}

function showEditor() {
  const edit = state.editor;
  $('editor').innerHTML = `
    <div class="panel-title"><h2 class="editor-title">${esc(edit.path)}</h2><div class="actions">
      ${edit.directory ? '' : `<a class="button" href="/api${botPath(state.instance, 'download?path=' + encodeURIComponent(edit.path))}">Download</a>`}
      <button id="edit-move" type="button">Move or rename</button><button id="edit-delete" class="danger" type="button">Delete</button></div></div>
    ${edit.directory ? '<p class="note">Folder</p>' : edit.problem ? `<p class="note">${esc(edit.problem)}</p>` : `
    <textarea id="file-editor" aria-label="File content" spellcheck="false" autocapitalize="off" wrap="off"></textarea>
    <div class="panel-title"><span id="editor-state" class="note">${size(edit.size)}</span>
      <button class="primary" id="edit-save" type="button">Save file</button></div>`}`;
  if ($('file-editor')) {
    const field = $('file-editor');
    field.value = edit.text;
    field.oninput = () => {
      edit.dirty = field.value !== edit.text;
      $('editor-state').textContent = edit.dirty ? 'Unsaved changes' : size(edit.size);
    };
    const save = async () => {
      const data = await currentCall('file', { path: edit.path, content: field.value, etag: edit.etag }, 'PUT');
      if (state.editor !== edit) return;
      Object.assign(edit, data, { dirty: false });
      field.value = data.text;
      $('editor-state').textContent = 'Saved to draft';
      await fetchFiles();
      toast('File saved.');
    };
    handle($('edit-save'), save);
    field.onkeydown = event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        $('edit-save').click();
      }
    };
  }
  handle($('edit-move'), async () => {
    if (!canLeave()) return;
    const target = await ask({ title: 'Move or rename', label: 'New path inside the draft', value: edit.path, confirm: 'Move' });
    if (!target || target === edit.path) return;
    await currentCall('file-action', { action: 'move', path: edit.path, target });
    state.editor = null;
    $('editor').innerHTML = '<p class="muted">Select a file to edit or download.</p>';
    await fetchFiles();
  });
  handle($('edit-delete'), async () => {
    if (!await ask({ title: 'Delete ' + edit.path + '?', detail: 'This removes the file or folder from the draft.', confirm: 'Delete' })) return;
    await currentCall('file-action', { action: 'remove', path: edit.path });
    state.editor = null;
    $('editor').innerHTML = '<p class="muted">Select a file to edit or download.</p>';
    await fetchFiles();
  });
}

function renderVariables() {
  const bot = state.instance;
  $('view').innerHTML = `
    <form id="variable-form" class="panel stack" autocomplete="off">
      <div><h2>Discord settings</h2><p class="note">Find the token under Bot and the Application ID under General Information in the
        <a href="https://discord.com/developers/applications" target="_blank" rel="noopener">Discord Developer Portal</a>.</p></div>
      <label class="label">Bot token
        <input type="password" name="token" autocomplete="new-password" spellcheck="false" placeholder="Enter or replace token">
        <small>Saved to Northflank as <code>${esc(bot.options.tokenKey)}</code>.</small>
      </label>
      <div class="split">
        <label class="label">Application ID (Client ID)
          <input name="applicationId" inputmode="numeric" value="${esc(bot.applicationId)}" maxlength="22" placeholder="Filled in by Test Connection">
        </label>
        <label class="label">Server ID (Guild ID)
          <input name="guildId" inputmode="numeric" value="${esc(bot.guildId)}" maxlength="22" placeholder="Optional test server">
        </label>
      </div>
      <div class="actions"><button id="test-discord" type="button">Test Connection</button><span id="discord-test-result" class="note"></span></div>
      <label class="label">Add or update variables
        <textarea class="code" name="envText" spellcheck="false" autocapitalize="off" placeholder="XR_PREFIX=,&#10;LOG_LEVEL=INFO"></textarea>
        <small>Paste .env assignments here. Only the provided keys are updated. Bot-specific options take effect if its source reads those keys.</small>
      </label>
      <div class="actions"><button type="button" id="import-env">Import .env file</button>
        <input id="env-file" type="file" accept=".env,text/plain" hidden></div>
      <div class="actions"><button type="submit" value="save" class="primary">Save Variables</button>
        <button type="submit" value="deploy">Save &amp; Redeploy</button></div>
    </form>
    <section class="panel"><div class="panel-title"><h2>Configured variables</h2></div><div class="variable-list" id="variable-names"></div></section>`;
  const form = $('variable-form');
  $('import-env').onclick = () => $('env-file').click();
  $('env-file').onchange = async () => {
    const file = $('env-file').files[0];
    $('env-file').value = '';
    if (!file) return;
    if (file.size > 64 * 1024) return toast('Use an .env file under 64 KiB.', true);
    try { form.elements.namedItem('envText').value = await file.text(); }
    catch { toast('Could not open the .env file.', true); }
  };
  const showNames = keys => {
    $('variable-names').innerHTML = keys.length ? keys.map(key => `<code>${esc(key)}</code>`).join('')
      : '<p class="note">No configured variables to display yet.</p>';
  };
  showNames(bot.variableNames);
  if (bot.serviceId) {
    const sequence = state.sequence;
    api(botPath(bot, 'variables')).then(({ names: keys }) => {
      if (state.sequence === sequence) showNames(keys);
    }).catch(() => {});
  }
  handle($('test-discord'), async () => {
    const fields = new FormData(form);
    $('discord-test-result').textContent = 'Checking with Discord…';
    try {
      const { application } = await currentCall('discord-test', {
        token: fields.get('token'), applicationId: fields.get('applicationId'),
      });
      if (form.isConnected) {
        form.elements.namedItem('applicationId').value = application.id;
        $('discord-test-result').textContent = 'Verified ' + application.name;
      }
    } catch (error) {
      if (form.isConnected) $('discord-test-result').textContent = error.message;
      throw error;
    }
  });
  onSubmit(form, async (fields, button) => {
    const sequence = state.sequence;
    const { instance } = await api(botPath(bot, 'variables'), Object.fromEntries(fields));
    updateInstance(instance);
    if (form.isConnected) {
      form.elements.namedItem('token').value = '';
      form.elements.namedItem('envText').value = '';
      form.elements.namedItem('applicationId').value = instance.applicationId;
      form.elements.namedItem('guildId').value = instance.guildId;
      showNames(instance.variableNames);
    }
    if (button?.value === 'deploy') {
      toast('Variables saved. Sending the saved draft to Northflank…');
      await api(botPath(instance, 'deploy'), {});
      if (state.sequence === sequence) navigate(instance, 'Deployments', false);
    } else toast('Variables saved in Northflank. Redeploy to apply them.');
  });
}

const option = (value, label, selected) =>
  `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`;

function renderStartup() {
  const bot = state.instance;
  const config = bot.options;
  $('view').innerHTML = `
    <form class="panel stack" id="service-form">
      <div><h2>Northflank service</h2><p class="note">Create a combined service in the configured Northflank project, then link it here. Each bot needs its own service.</p></div>
      <div id="service-picker" hidden><label class="label">Services in this project
        <select id="northflank-services"></select></label></div>
      <label class="label">Northflank Service ID
        <input name="serviceId" value="${esc(bot.serviceId || '')}" maxlength="63" class="code" placeholder="Paste service ID" required>
      </label>
      <div class="actions"><button type="submit" class="primary">Link Service</button>
        ${state.status?.northflankUrl ? `<a class="button" href="${esc(state.status.northflankUrl)}" target="_blank" rel="noopener">Open Northflank ↗</a>` : ''}</div>
    </form>
    <form class="panel stack" id="startup-form">
      <div class="panel-title"><h2>Runtime and startup</h2><button type="button" id="detect">Detect from files</button></div>
      <div class="split"><label class="label">Instance name<input name="name" maxlength="64" value="${esc(bot.name)}" required></label>
        <label class="label">Runtime preset<select name="runtime">${Object.entries(names).map(([key, label]) => option(key, label, config.runtime)).join('')}</select></label></div>
      <div class="split"><label class="label">Node.js version<select name="node">
        ${['22','24','26'].map(value => option(value, value, config.node)).join('')}</select></label>
        <label class="label">Python version<select name="python">
        ${['3.11','3.12','3.13','3.14'].map(value => option(value, value, config.python)).join('')}</select></label></div>
      <div class="split"><label class="label">Project root inside draft<input name="root" class="code" value="${esc(config.root)}" placeholder="Draft root"></label>
        <label class="label">Token variable name<input name="tokenKey" class="code" value="${esc(config.tokenKey)}" required></label></div>
      <label class="label">Start command<input name="start" class="code" value="${esc(config.start)}" placeholder="npm start or python bot.py" maxlength="800"></label>
      <label class="label">Extra build commands <small>Runs in the Northflank build after dependency installation.</small>
        <textarea name="build" class="code" maxlength="8000" placeholder="npm run build" spellcheck="false">${esc(config.build)}</textarea></label>
      <label class="label">Restart policy<select name="restart">
        ${option('ON_FAILURE','On failure', config.restart)}${option('NEVER','Never', config.restart)}${option('ALWAYS','Always (paid plans)', config.restart)}
      </select></label>
      <label class="check"><input type="checkbox" name="media" ${config.media ? 'checked' : ''}> Install FFmpeg and FFprobe</label>
      <label class="check"><input type="checkbox" name="legacyEnv" ${config.legacyEnv ? 'checked' : ''}> Generate .env at startup for bots that read a file</label>
      <label class="check" id="xr-full"><input type="checkbox" name="xrFull" ${config.xrFull ? 'checked' : ''}> Install XR’s optional CPU AI and audio packages at build time</label>
      <div class="actions"><button type="submit" class="primary">Save Startup</button></div>
    </form>`;
  const serviceForm = $('service-form');
  onSubmit(serviceForm, async fields => {
    if (bot.serviceId && bot.serviceId !== fields.get('serviceId').trim() && !await ask({
      title: 'Link a different service?', detail: 'Future actions in this instance will target the new service. Any running bot on the previous service must be managed there.',
      confirm: 'Link different service',
    })) return;
    const { instance } = await api(botPath(bot, 'link'), { serviceId: fields.get('serviceId').trim() });
    updateInstance(instance);
    toast('Northflank service linked.');
    refreshStatus(true);
  });
  if (state.panel.northflankConfigured) {
    api('/northflank/services').then(({ services }) => {
      if (!serviceForm.isConnected || !services.length) return;
      $('service-picker').hidden = false;
      $('northflank-services').innerHTML = '<option value="">Select a service</option>' +
        services.map(service => option(service.id, service.name, bot.serviceId)).join('');
      $('northflank-services').onchange = () => {
        if ($('northflank-services').value) serviceForm.elements.namedItem('serviceId').value = $('northflank-services').value;
      };
    }).catch(() => {});
  }
  const form = $('startup-form');
  const runtimeField = form.elements.namedItem('runtime');
  const refreshPreset = () => { $('xr-full').hidden = runtimeField.value !== 'xr'; };
  runtimeField.onchange = refreshPreset;
  refreshPreset();
  handle($('detect'), async () => {
    const { options } = await api(botPath(bot, 'detect'), {});
    if (!form.isConnected) return;
    for (const [key, value] of Object.entries(options)) {
      const field = form.elements.namedItem(key);
      if (!field) continue;
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value;
    }
    refreshPreset();
    toast('Detected ' + names[options.runtime] + '. Save Startup to apply.');
  });
  onSubmit(form, async fields => {
    const options = Object.fromEntries(fields);
    const name = options.name;
    delete options.name;
    for (const key of ['media', 'legacyEnv', 'xrFull']) options[key] = fields.has(key);
    const { instance } = await api(botPath(bot, 'settings'), { name, options });
    updateInstance(instance);
    if (form.isConnected) $('page').querySelector('h1').textContent = instance.name;
    toast('Startup settings saved.');
  });
}

function releaseRows(releases, backup) {
  if (!releases.length) return '<p class="muted">No saved versions yet.</p>';
  return releases.map(release => `
    <div class="row"><div><strong>${esc(release.label)}</strong> ${badge(release.status)}
      <div class="note">${esc(stamp(release.createdAt))} · ${esc(names[release.options.runtime])}</div>
      ${release.note ? `<p class="note error">${esc(release.note)}</p>` : ''}</div>
      <div class="actions">
        <a class="button" href="/api${botPath(state.instance, 'export?release=' + encodeURIComponent(release.id))}">ZIP</a>
        <button type="button" data-restore="${esc(release.id)}">Restore draft</button>
        ${!backup && state.instance.serviceId ? `<button type="button" data-redeploy="${esc(release.id)}">Deploy version</button>` : ''}
        <button type="button" class="danger" data-delete="${esc(release.id)}">Delete</button>
      </div>
    </div>`).join('');
}

function bindReleases(element, bot) {
  for (const button of element.querySelectorAll('[data-restore]')) handle(button, async () => {
    if (!await ask({ title: 'Restore this version to the draft?', detail: 'This replaces draft files and startup settings.', confirm: 'Restore draft' })) return;
    const { instance } = await api(botPath(bot, 'restore'), { releaseId: button.dataset.restore });
    updateInstance(instance);
    navigate(instance, 'Files', false);
    toast('Version restored to the draft.');
  });
  for (const button of element.querySelectorAll('[data-redeploy]')) handle(button, async () => {
    if (!await ask({ title: 'Deploy this version?', detail: 'Northflank will build the saved source with the current service variables.', confirm: 'Deploy version' })) return;
    await api(botPath(bot, 'deploy'), { releaseId: button.dataset.redeploy });
    toast('Sending saved version to Northflank.');
    await fetchReleases();
  });
  for (const button of element.querySelectorAll('[data-delete]')) handle(button, async () => {
    if (!await ask({ title: 'Delete this source snapshot?', detail: 'Download its ZIP first if you might need it again.', confirm: 'Delete snapshot' })) return;
    await api(botPath(bot, 'delete-snapshot'), { releaseId: button.dataset.delete });
    toast('Snapshot deleted.');
    await fetchReleases();
  });
}

function renderDeployments() {
  $('view').innerHTML = `
    <section class="panel"><div class="panel-title"><div><h2>Deployment history</h2>
      <p class="note">Deploy a saved version to roll back source or startup changes.</p></div>
      <button type="button" id="refresh-releases">Refresh</button></div>
      <div id="release-list"><p class="muted">Loading history…</p></div>
    </section>`;
  handle($('refresh-releases'), fetchReleases);
  fetchReleases();
}

function renderBackups() {
  const bot = state.instance;
  $('view').innerHTML = `
    <section class="panel"><div class="panel-title"><div><h2>Source backups</h2><p class="note">Save a copy of the current draft and startup settings.</p></div>
      <button class="primary" type="button" id="create-backup">Create backup</button></div>
      <div id="release-list"><p class="muted">Loading backups…</p></div></section>
    <section class="panel"><div class="panel-title"><h2>Bot data volume</h2><button type="button" id="refresh-volume">Refresh</button></div>
      <div id="volume-backups"><p class="note">${bot.serviceId ? 'Checking the Northflank volume…' : 'Link a Northflank service to view data backups.'}</p></div>
    </section>`;
  handle($('create-backup'), async () => {
    const label = await ask({ title: 'Create a source backup', label: 'Backup name', value: 'Source backup', confirm: 'Create backup' });
    if (!label) return;
    await api(botPath(bot, 'snapshot'), { label });
    toast('Source backup saved.');
    await fetchReleases();
  });
  handle($('refresh-volume'), fetchVolume);
  fetchReleases();
  if (bot.serviceId) fetchVolume();
}

async function fetchReleases() {
  const target = $('release-list');
  if (!target || !state.instance || state.releaseBusy) return;
  const sequence = state.sequence;
  const bot = state.instance;
  state.releaseBusy = true;
  try {
    const { releases } = await api(botPath(bot, 'releases'));
    if (sequence !== state.sequence) return;
    const backup = state.tab === 'Backups';
    target.innerHTML = releaseRows(releases.filter(row => (row.status === 'BACKUP') === backup), backup);
    bindReleases(target, bot);
  } catch (error) { if (sequence === state.sequence) target.textContent = error.message; }
  finally { state.releaseBusy = false; }
}

async function fetchVolume() {
  const target = $('volume-backups');
  const bot = state.instance;
  const sequence = state.sequence;
  try {
    const reply = await api(botPath(bot, 'backups'));
    if (sequence !== state.sequence) return;
    if (!reply.volume) {
      target.innerHTML = `<p class="note">Attach a volume to this bot in Northflank to back up persistent data.</p>
        <a class="button" href="${esc(reply.northflankUrl)}" target="_blank" rel="noopener">Open Northflank ↗</a>`;
      return;
    }
    target.innerHTML = `<div class="panel-title"><span class="code">${esc(reply.volume.mountPath)}</span><div class="actions">
      <a class="button" href="${esc(reply.northflankUrl)}" target="_blank" rel="noopener">Restore in Northflank ↗</a>
      <button type="button" id="create-volume-backup">Back up volume</button></div></div>
      ${reply.backups.length ? reply.backups.map(item => `<div class="row">
        <strong>${esc(item.name || 'Volume backup')}</strong><small>${esc(stamp(item.createdAt))}</small></div>`).join('') :
      '<p class="note">No volume backups yet.</p>'}`;
    handle($('create-volume-backup'), async () => {
      await api(botPath(bot, 'volume-backup'), {});
      toast('Volume backup requested.');
      await fetchVolume();
    });
  } catch (error) { if (sequence === state.sequence) target.textContent = error.message; }
}

function renderUsage() {
  $('view').innerHTML = `<section class="panel"><div class="panel-title"><div>
    <h2>Resource usage</h2><p class="note">Northflank metrics for the last hour.</p></div>
    <button type="button" id="refresh-usage">Refresh</button></div>
    <div id="metric-values"><p class="note">${state.instance.serviceId ? 'Loading metrics…' : 'Link a Northflank service to view metrics.'}</p></div></section>`;
  handle($('refresh-usage'), fetchUsage);
  if (state.instance.serviceId) fetchUsage();
}

function metricRows(data, path = [], rows = []) {
  if (rows.length >= 65 || path.length > 6) return rows;
  if (typeof data === 'number' || typeof data === 'string') {
    const name = path.join(' ');
    if (/\b(cpu|memory|disk|volume|ram|egress|ingress|network)\b/i.test(name.replace(/[_-]/g, ' '))) {
      rows.push({ name, value: data });
    }
  } else if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data)) {
      const label = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
      metricRows(value, /^\d+$/.test(key) ? path : [...path, label], rows);
    }
  }
  return rows;
}

async function fetchUsage() {
  const target = $('metric-values');
  const bot = state.instance;
  const sequence = state.sequence;
  try {
    const result = await api(botPath(bot, 'metrics'));
    if (sequence !== state.sequence) return;
    const rows = metricRows(result.metrics);
    target.innerHTML = `
      <div class="metric-table">${rows.length ? rows.map(row => `<div class="row"><span>${esc(row.name)}</span><strong>${esc(row.value)}</strong></div>`).join('') :
      '<p class="note">Northflank has not returned a usage summary for this service yet.</p>'}</div>
      <p><a href="${esc(result.northflankUrl)}" target="_blank" rel="noopener">Open metrics in Northflank ↗</a></p>`;
  } catch (error) {
    if (sequence === state.sequence) {
      target.textContent = error.message;
      if (state.status?.northflankUrl) target.insertAdjacentHTML('beforeend',
        `<p><a href="${esc(state.status.northflankUrl)}" target="_blank" rel="noopener">Open Northflank ↗</a></p>`);
    }
  }
}

$('login-form').onsubmit = async event => {
  event.preventDefault();
  const button = $('login-form').querySelector('button');
  button.disabled = true;
  $('login-error').hidden = true;
  try {
    await api('/login', { password: $('owner-password').value });
    $('owner-password').value = '';
    await loadPanel();
  } catch (error) {
    $('login-error').textContent = error.message;
    $('login-error').hidden = false;
  } finally { button.disabled = false; }
};

for (const id of ['home', 'all-instances', 'mobile-home']) {
  $(id).onclick = () => navigate(null);
}
$('instance-picker').onchange = () => {
  const selected = state.panel.instances.find(row => row.id === $('instance-picker').value);
  if (!navigate(selected ?? null)) navigation();
};
handle($('side-add'), newInstance);
for (const id of ['logout','mobile-logout']) {
  handle($(id), async () => {
    if (!canLeave()) return;
    await api('/logout', {});
    showLogin();
  });
}
window.addEventListener('beforeunload', event => {
  if (state.editor?.dirty) { event.preventDefault(); event.returnValue = true; }
});
setInterval(() => {
  if (!state.instance || document.hidden) return;
  refreshStatus();
  if (state.tab === 'Console') fetchLogs();
  if (state.tab === 'Deployments') fetchReleases();
}, 10_000);
loadPanel().catch(error => {
  showLogin();
  if (error.message && !error.message.startsWith('Sign in')) toast(error.message, true);
});
