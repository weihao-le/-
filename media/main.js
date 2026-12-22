(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const TASK_NAMES = { flash: '烧录固件', erase: '擦除 Flash', info: '读取芯片信息', build: '构建并烧录', install: '安装编译环境' };

  const portSelect = $('portSelect');
  const chipSelect = $('chipSelect');
  const baudSelect = $('baudSelect');
  const toolSelect = $('toolSelect');
  const fqbnInput = $('fqbnInput');
  const fileList = $('fileList');
  const emptyFiles = $('emptyFiles');
  const logView = $('logView');
  const esptoolStatus = $('esptoolStatus');
  const notFoundBanner = $('notFoundBanner');
  const progressWrap = $('progressWrap');
  const progressBar = $('progressBar');
  const progressText = $('progressText');
  const stopBtn = $('stopBtn');
  const actionButtons = ['flashBtn', 'eraseBtn', 'chipInfoBtn', 'buildBtn', 'addFileBtn', 'clearFilesBtn', 'portRefreshBtn', 'refreshBtn', 'installBtn', 'pickDirBtn', 'clearDirBtn', 'installEnvBtn'];

  let busy = false;
  let activeLabel = '';

  function post(message) {
    vscode.postMessage(message);
  }

  function fillSelect(select, items, value) {
    select.textContent = '';
    for (const item of items) {
      const option = document.createElement('option');
      option.value = item.value;
      option.textContent = item.label;
      select.appendChild(option);
    }
    select.value = value;
    if (select.value !== value && items.length) select.value = items[0].value;
  }

  function setProgress(percent, text, stateClass) {
    progressWrap.classList.remove('hidden', 'active', 'success', 'error');
    if (stateClass) progressWrap.classList.add(stateClass);
    progressBar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    if (text !== undefined) progressText.textContent = text;
  }

  function renderPorts(payload) {
    const ports = payload.ports.slice();
    if (payload.port && !ports.some((p) => p.path === payload.port)) {
      ports.unshift({ path: payload.port, label: `${payload.port}（未扫描到）` });
    }
    if (!ports.length) {
      fillSelect(portSelect, [{ value: '', label: '未检测到串口' }], '');
      return;
    }
    fillSelect(portSelect, ports.map((p) => ({ value: p.path, label: p.label })), payload.port || ports[0].path);
    if (!payload.port && ports[0].path) post({ type: 'update', patch: { port: ports[0].path } });
  }

  function renderFiles(files) {
    fileList.textContent = '';
    emptyFiles.classList.toggle('hidden', files.length > 0);
    files.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'file-row';

      const nameBtn = document.createElement('button');
      nameBtn.className = 'file-name';
      nameBtn.title = `${item.file}\n点击更换固件`;
      nameBtn.textContent = item.file.split(/[\\/]/).pop();
      nameBtn.disabled = busy;
      nameBtn.addEventListener('click', () => post({ type: 'pickFile', index }));
      row.appendChild(nameBtn);

      const addrInput = document.createElement('input');
      addrInput.type = 'text';
      addrInput.className = 'addr-input';
      addrInput.value = item.address || '';
      addrInput.title = '烧录地址（十六进制）';
      addrInput.disabled = busy;
      addrInput.addEventListener('change', () => post({ type: 'update', index, patch: { address: addrInput.value } }));
      addrInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') addrInput.blur();
      });
      row.appendChild(addrInput);

      const removeBtn = document.createElement('button');
      removeBtn.className = 'icon-btn';
      removeBtn.textContent = '移除';
      removeBtn.disabled = busy;
      removeBtn.addEventListener('click', () => post({ type: 'removeFile', index }));
      row.appendChild(removeBtn);

      fileList.appendChild(row);
    });
  }

  function appendLogLine(line) {
    const div = document.createElement('div');
    div.className = `log-line ${line.level || 'info'}`;
    div.textContent = line.text;
    logView.appendChild(div);
    while (logView.childElementCount > 400) logView.removeChild(logView.firstElementChild);
    logView.scrollTop = logView.scrollHeight;
  }

  function applyBusy() {
    for (const id of actionButtons) $(id).disabled = busy;
    portSelect.disabled = busy;
    chipSelect.disabled = busy;
    baudSelect.disabled = busy;
    toolSelect.disabled = busy;
    fqbnInput.disabled = busy;
    stopBtn.classList.toggle('hidden', !busy);
    for (const el of fileList.querySelectorAll('button, input')) el.disabled = busy;
  }

  function renderProject(project) {
    const el = $('projectStatus');
    const clearBtn = $('clearDirBtn');
    clearBtn.classList.toggle('hidden', !project || !project.source || project.source !== 'selected');
    const typeNames = { arduino: 'Arduino', platformio: 'PlatformIO', idf: 'ESP-IDF' };
    const dirText = project && project.dir ? `（${project.dir}${project.source === 'selected' ? '，手动指定' : '，当前打开的文件夹'}）` : '';
    if (!project || !project.opened) {
      el.className = 'project-status';
      el.textContent = '未指定工程文件夹：点击「浏览工程文件夹」选择，或在编辑器中打开工程文件夹。';
      return;
    }
    if (project.valid) {
      el.className = 'project-status ok';
      el.textContent = `✓ 工程检测通过：${typeNames[project.type] || ''} ${project.label || ''}${dirText}，可以构建并烧录。`;
    } else {
      el.className = 'project-status error';
      el.textContent = `✗ 工程检测未通过：${project.problems.join(' ')}${dirText}`;
    }
  }

  function renderState(payload) {
    busy = Boolean(payload.busy);
    if (payload.esptool && payload.esptool.found) {
      esptoolStatus.textContent = `esptool ${payload.esptool.version}`;
      esptoolStatus.className = 'pill ok';
      esptoolStatus.title = payload.esptool.source;
      notFoundBanner.classList.add('hidden');
    } else {
      esptoolStatus.textContent = '未检测到 esptool';
      esptoolStatus.className = 'pill bad';
      esptoolStatus.title = '';
      notFoundBanner.classList.remove('hidden');
    }
    renderPorts(payload);
    fillSelect(chipSelect, payload.chips.map((c) => ({ value: c.value, label: c.label })), payload.chip);
    fillSelect(baudSelect, payload.baudRates.map((b) => ({ value: String(b), label: String(b) })), String(payload.baud));
    fqbnInput.value = payload.fqbn || '';
    renderProject(payload.project);
    renderFiles(payload.files);
    logView.textContent = '';
    for (const line of payload.logs || []) appendLogLine(line);
    applyBusy();
    if (busy && payload.task) {
      activeLabel = TASK_NAMES[payload.task] || '处理';
      setProgress(0, `${activeLabel}中… 0%`, 'active');
    }
  }

  portSelect.addEventListener('change', () => post({ type: 'update', patch: { port: portSelect.value } }));
  chipSelect.addEventListener('change', () => post({ type: 'update', patch: { chip: chipSelect.value } }));
  baudSelect.addEventListener('change', () => post({ type: 'update', patch: { baud: Number(baudSelect.value) } }));
  fqbnInput.addEventListener('change', () => post({ type: 'update', patch: { fqbn: fqbnInput.value } }));

  $('addFileBtn').addEventListener('click', () => post({ type: 'addFiles' }));
  $('clearFilesBtn').addEventListener('click', () => post({ type: 'clearFiles' }));
  $('portRefreshBtn').addEventListener('click', () => post({ type: 'ready' }));
  $('refreshBtn').addEventListener('click', () => post({ type: 'refresh' }));
  $('installBtn').addEventListener('click', () => post({ type: 'installEsptool' }));
  $('settingsBtn').addEventListener('click', () => post({ type: 'openSettings' }));
  $('flashBtn').addEventListener('click', () => post({ type: 'flash' }));
  $('eraseBtn').addEventListener('click', () => post({ type: 'erase' }));
  $('chipInfoBtn').addEventListener('click', () => post({ type: 'chipInfo' }));
  $('stopBtn').addEventListener('click', () => post({ type: 'stop' }));
  $('buildBtn').addEventListener('click', () => post({ type: 'buildFlash', tool: toolSelect.value }));
  $('clearLogBtn').addEventListener('click', () => {
    logView.textContent = '';
  });
  $('pickDirBtn').addEventListener('click', () => post({ type: 'pickProjectDir' }));
  $('clearDirBtn').addEventListener('click', () => post({ type: 'clearProjectDir' }));
  $('installEnvBtn').addEventListener('click', () => post({ type: 'installEnv' }));

  window.addEventListener('message', (event) => {
    const message = event.data;
    switch (message.type) {
      case 'state':
        renderState(message.payload);
        break;
      case 'log':
        appendLogLine(message.line);
        break;
      case 'status':
        busy = Boolean(message.busy);
        applyBusy();
        if (busy) {
          activeLabel = message.label || '处理';
          setProgress(0, `${activeLabel}中… 0%`, 'active');
        }
        break;
      case 'progress':
        setProgress(message.percent, `${activeLabel}中 ${message.percent}%`, 'active');
        break;
      case 'result': {
        const name = TASK_NAMES[message.task] || '操作';
        if (message.ok) {
          setProgress(100, `${name}成功`, 'success');
        } else {
          const current = parseInt(progressBar.style.width, 10) || 0;
          setProgress(current, message.message || `${name}失败`, 'error');
        }
        break;
      }
      default:
        break;
    }
  });

  post({ type: 'ready' });
})();
