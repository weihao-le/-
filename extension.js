'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const esptool = require('./src/esptool');

const ESP32_INDEX_URL = 'https://espressif.github.io/arduino-esp32/package_esp32_index.json';
const ESP32_CORE_ID = 'esp32:esp32';

const state = { port: '', chip: 'auto', baud: 921600, fqbn: '', projectDir: '', files: [] };
const logs = [];
let panelView = null;
let statusBar = null;
let esptoolCache = null;
let portsCache = [];
let activeChild = null;
let busy = false;
let currentTask = null;
let stopping = false;
let projectCache = null;
let probedChipCache = { port: '', chip: null };
let coreListCache = null;

function config() {
  return vscode.workspace.getConfiguration('esp32Flasher');
}

function workspaceCwd() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length ? folders[0].uri.fsPath : undefined;
}

function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function chipLabel(value) {
  const hit = esptool.CHIPS.find((c) => c.value === value);
  return hit ? hit.label : value;
}

// FQBN 板型名映射到 esptool 芯片名（长名优先，避免 esp32 误匹配 esp32s3）
function boardToChip(board) {
  const names = esptool.CHIPS.filter((c) => c.value !== 'auto').map((c) => c.value).sort((a, b) => b.length - a.length);
  const hit = names.find((n) => String(board).toLowerCase().includes(n));
  return hit || 'esp32';
}

// 构建烧录前探测开发板芯片型号（同串口结果缓存），用于校验 FQBN 与实际芯片是否匹配
async function probeChip() {
  if (!state.port) return null;
  if (probedChipCache.port === state.port && probedChipCache.chip) return probedChipCache.chip;
  const info = await resolveEsptool();
  if (!info.ok) return null;
  const args = [...info.prefix, ...esptool.buildChipInfoArgs({ major: info.major, chip: 'auto', port: state.port, baud: state.baud })];
  const res = await execCapture(info.exe, args, 45000);
  if (res.code !== 0) {
    pushLog('芯片探测失败（可尝试按住 BOOT 键重试），本次跳过 FQBN 与芯片匹配校验。', 'warn');
    return null;
  }
  const chip = esptool.chipFromOutput(res.output);
  if (chip) {
    probedChipCache = { port: state.port, chip };
    pushLog(`已检测到开发板芯片：${chipLabel(chip)}`, 'success');
  }
  return chip;
}

function execCapture(exe, args, timeout = 15000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, cwd: workspaceCwd() });
    } catch (error) {
      resolve({ code: -1, output: '', error });
      return;
    }
    let output = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ code: -1, output, error: new Error('timeout') });
    }, timeout);
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', (error) => finish({ code: -1, output, error }));
    child.on('close', (code) => finish({ code, output }));
  });
}

// Windows 下 py/python launcher 会再派生子进程，需按进程树结束，避免烧录进程残留占用串口
function killProcessTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      return;
    } catch (error) {
      // taskkill 不可用时退回直接 kill
    }
  }
  child.kill();
}

function pythonCandidates() {
  const list = [];
  const add = (exe, prefix = []) => {
    if (!exe) return;
    if (!list.some((c) => c.exe === exe && c.prefix.join(' ') === prefix.join(' '))) list.push({ exe, prefix });
  };
  add((config().get('pythonPath') || '').trim());
  add('python');
  add('python3');
  if (process.platform === 'win32') add('py', ['-3']);
  return list;
}

function esptoolCandidates() {
  const list = [];
  const custom = (config().get('esptoolPath') || '').trim();
  if (custom) {
    if (/\.py$/i.test(custom)) {
      for (const py of pythonCandidates()) list.push({ exe: py.exe, prefix: [...py.prefix, custom], source: custom });
    } else {
      list.push({ exe: custom, prefix: [], source: custom });
    }
  }
  for (const py of pythonCandidates()) {
    const prefix = [...py.prefix, '-m', 'esptool'];
    list.push({ exe: py.exe, prefix, source: `${py.exe} ${prefix.join(' ')}` });
  }
  list.push({ exe: 'esptool', prefix: [], source: 'esptool' });
  list.push({ exe: 'esptool.py', prefix: [], source: 'esptool.py' });
  return list;
}

async function resolveEsptool(force = false) {
  if (esptoolCache && !force) return esptoolCache;
  esptoolCache = { ok: false };
  for (const candidate of esptoolCandidates()) {
    const res = await execCapture(candidate.exe, [...candidate.prefix, 'version'], 15000);
    if (res.code !== 0) continue;
    const version = esptool.parseEsptoolVersion(res.output);
    if (!version) continue;
    esptoolCache = {
      ok: true,
      exe: candidate.exe,
      prefix: candidate.prefix,
      source: candidate.source,
      version: version.raw.replace(/^esptool(\.py)?\s+/i, '').replace(/^v/i, ''),
      major: version.major
    };
    break;
  }
  return esptoolCache;
}

async function listPorts() {
  const script = "import json;from serial.tools import list_ports;print(json.dumps([{'path':p.device,'description':p.description} for p in list_ports.comports()]))";
  for (const py of pythonCandidates()) {
    const res = await execCapture(py.exe, [...py.prefix, '-c', script], 10000);
    if (res.code !== 0) continue;
    try {
      const items = JSON.parse(res.output.trim().split(/\r?\n/).pop());
      return items.map((p) => ({
        path: p.path,
        label: p.description && p.description !== 'n/a' ? `${p.path} — ${p.description}` : p.path
      }));
    } catch (error) {
      continue;
    }
  }
  if (process.platform === 'win32') {
    const res = await execCapture('powershell.exe', ['-NoProfile', '-Command', '[System.IO.Ports.SerialPort]::GetPortNames()'], 10000);
    if (res.code === 0) {
      return res.output.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((p) => ({ path: p, label: p }));
    }
  }
  return [];
}

function pushLog(text, level = 'info') {
  const line = { text, level };
  logs.push(line);
  if (logs.length > 400) logs.shift();
  post({ type: 'log', line });
}

function post(message) {
  if (panelView && panelView.webview) panelView.webview.postMessage(message);
}

async function sendState(refreshPorts = false) {
  if (refreshPorts) portsCache = await listPorts();
  const info = await resolveEsptool();
  const project = await inspectProject();
  post({
    type: 'state',
    payload: {
      port: state.port,
      chip: state.chip,
      baud: state.baud,
      fqbn: state.fqbn,
      projectDir: state.projectDir,
      files: state.files,
      chips: esptool.CHIPS,
      baudRates: esptool.BAUD_RATES,
      ports: portsCache,
      esptool: info.ok ? { found: true, version: info.version, major: info.major, source: info.source } : { found: false },
      project,
      busy,
      task: currentTask,
      logs
    }
  });
}

function persist(context) {
  context.globalState.update('esp32Flasher.port', state.port);
  context.globalState.update('esp32Flasher.chip', state.chip);
  context.globalState.update('esp32Flasher.baud', state.baud);
  context.globalState.update('esp32Flasher.fqbn', state.fqbn);
  context.globalState.update('esp32Flasher.projectDir', state.projectDir);
  context.workspaceState.update('esp32Flasher.files', state.files);
}

function loadState(context) {
  state.port = context.globalState.get('esp32Flasher.port', '');
  state.chip = context.globalState.get('esp32Flasher.chip', 'auto');
  state.baud = context.globalState.get('esp32Flasher.baud', 921600);
  state.fqbn = context.globalState.get('esp32Flasher.fqbn', '') || config().get('arduinoFqbn') || 'esp32:esp32:esp32';
  state.projectDir = context.globalState.get('esp32Flasher.projectDir', '');
  const files = context.workspaceState.get('esp32Flasher.files', []);
  state.files = Array.isArray(files) ? files.filter((f) => f && typeof f.file === 'string') : [];
}

function updateStatusBar(text, tooltip) {
  if (!statusBar) return;
  statusBar.text = text;
  statusBar.tooltip = tooltip || '打开 ESP32 烧录面板';
}

function renderHtml(webview) {
  const mediaRoot = vscode.Uri.file(path.join(__dirname, 'media'));
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'style.css'));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.js'));
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return fs.readFileSync(path.join(__dirname, 'src', 'panel.html'), 'utf8')
    .replace(/\{\{cspSource\}\}/g, webview.cspSource)
    .replace(/\{\{nonce\}\}/g, nonce)
    .replace(/\{\{css\}\}/g, String(cssUri))
    .replace(/\{\{js\}\}/g, String(jsUri));
}

async function pickFirmwareFiles(multiple) {
  const uris = await vscode.window.showOpenDialog({
    canSelectMany: multiple,
    openLabel: multiple ? '添加固件' : '选择固件',
    filters: { '固件文件 (bin)': ['bin'], '所有文件': ['*'] }
  });
  return uris || [];
}

async function handleMessage(message, context) {
  switch (message.type) {
    case 'ready':
      sendState(true);
      break;
    case 'refresh':
      esptoolCache = null;
      projectCache = null;
      coreListCache = null;
      sendState(true);
      break;
    case 'update': {
      const patch = message.patch || {};
      let fqbnChanged = false;
      if (typeof patch.port === 'string') state.port = patch.port;
      if (typeof patch.chip === 'string' && esptool.CHIPS.some((c) => c.value === patch.chip)) state.chip = patch.chip;
      if (Number(patch.baud) > 0) state.baud = Number(patch.baud);
      if (typeof patch.fqbn === 'string' && patch.fqbn.trim()) {
        const next = patch.fqbn.trim();
        fqbnChanged = next !== state.fqbn;
        state.fqbn = next;
        projectCache = null;
      }
      if (typeof patch.address === 'string' && Number.isInteger(message.index)) {
        const target = state.files[message.index];
        if (target) target.address = patch.address.trim();
      }
      persist(context);
      if (fqbnChanged) await sendState();
      break;
    }
    case 'addFiles': {
      const uris = await pickFirmwareFiles(true);
      let added = 0;
      for (const uri of uris) {
        const file = uri.fsPath;
        if (state.files.some((f) => f.file === file)) continue;
        state.files.push({ file, address: esptool.guessOffset(file, state.chip) });
        added++;
      }
      if (added) persist(context);
      sendState();
      break;
    }
    case 'pickFile': {
      const target = state.files[message.index];
      if (!target) break;
      const uris = await pickFirmwareFiles(false);
      if (!uris.length) break;
      target.file = uris[0].fsPath;
      target.address = esptool.guessOffset(target.file, state.chip);
      persist(context);
      sendState();
      break;
    }
    case 'removeFile':
      if (Number.isInteger(message.index)) {
        state.files.splice(message.index, 1);
        persist(context);
        sendState();
      }
      break;
    case 'clearFiles':
      state.files = [];
      persist(context);
      sendState();
      break;
    case 'flash':
      await runTask('flash');
      break;
    case 'erase':
      await runTask('erase');
      break;
    case 'chipInfo':
      await runTask('info');
      break;
    case 'stop':
      if (activeChild && busy) {
        stopping = true;
        pushLog('正在停止当前任务…', 'warn');
        killProcessTree(activeChild);
      }
      break;
    case 'installEsptool':
      await installEsptool();
      break;
    case 'installEnv':
      await installArduinoEnv();
      break;
    case 'buildFlash':
      await buildAndFlash(message.tool);
      break;
    case 'pickProjectDir': {
      const uris = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: '选择工程文件夹'
      });
      if (uris && uris.length) {
        state.projectDir = uris[0].fsPath;
        projectCache = null;
        persist(context);
        pushLog(`已选择工程文件夹：${state.projectDir}`, 'info');
      }
      sendState();
      break;
    }
    case 'clearProjectDir':
      state.projectDir = '';
      projectCache = null;
      persist(context);
      pushLog('已改为使用当前打开的文件夹检测工程。', 'info');
      sendState();
      break;
    case 'openSettings':
      vscode.commands.executeCommand('workbench.action.openSettings', 'esp32Flasher');
      break;
    default:
      break;
  }
}

const TASK_NAMES = { flash: '烧录固件', erase: '擦除 Flash', info: '读取芯片信息' };

async function runTask(task) {
  if (busy) return;
  if (task === 'flash') {
    if (!state.files.length) return rejectTask(task, '请先添加至少一个固件文件。');
    const missing = state.files.find((f) => !fs.existsSync(f.file));
    if (missing) return rejectTask(task, `固件文件不存在：${missing.file}`);
    const badAddr = state.files.find((f) => !esptool.isValidAddress(f.address));
    if (badAddr) return rejectTask(task, `烧录地址无效：${badAddr.address || '(空)'}，应为十六进制如 0x10000。`);
  }
  if (!state.port) return rejectTask(task, '请先选择串口（若列表为空，请连接开发板后点击刷新）。');

  const info = await resolveEsptool();
  if (!info.ok) {
    pushLog('未检测到 esptool，请先安装 esptool 或检查 Python 路径设置。', 'error');
    return rejectTask(task, '未检测到 esptool', true);
  }

  const options = { major: info.major, chip: state.chip, port: state.port, baud: state.baud, files: state.files };
  const args = task === 'flash' ? esptool.buildFlashArgs(options)
    : task === 'erase' ? esptool.buildEraseArgs(options)
    : esptool.buildChipInfoArgs(options);
  const fullArgs = [...info.prefix, ...args];

  busy = true;
  currentTask = task;
  stopping = false;
  updateStatusBar(`$(sync~spin) ESP32 ${TASK_NAMES[task]}中`, `${info.exe} ${fullArgs.join(' ')}`);
  post({ type: 'status', busy: true, task, label: TASK_NAMES[task] });
  pushLog(`$ ${info.exe} ${fullArgs.join(' ')}`);

  const result = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(info.exe, fullArgs, { windowsHide: true, cwd: workspaceCwd(), env: { ...process.env, NO_COLOR: '1' } });
    } catch (error) {
      pushLog(`启动 esptool 失败：${error.message}`, 'error');
      resolve({ ok: false, code: -1, output: '' });
      return;
    }
    activeChild = child;
    let output = '';
    let buffer = '';
    const consume = (chunk) => {
      const text = stripAnsi(chunk.toString());
      output += text;
      buffer += text;
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (/\(\d+\s*%\s*\)/.test(line)) continue;
        pushLog(line, /error|fatal|failed|exception/i.test(line) ? 'error' : 'info');
      }
      const percent = esptool.parseProgress(text);
      if (percent !== null) {
        post({ type: 'progress', percent });
        updateStatusBar(`$(sync~spin) ESP32 ${TASK_NAMES[task]} ${percent}%`);
      }
    };
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    child.on('error', (error) => {
      pushLog(`启动 esptool 失败：${error.message}`, 'error');
      resolve({ ok: false, code: -1, output });
    });
    child.on('close', (code) => {
      const rest = buffer.trim();
      if (rest && !/\(\d+\s*%\s*\)/.test(rest)) pushLog(rest);
      resolve({ ok: code === 0 && !stopping, code, output, stopped: stopping });
    });
  });

  activeChild = null;
  busy = false;
  currentTask = null;
  stopping = false;
  updateStatusBar('$(circuit-board) ESP32');

  let ok = result.ok;
  let message = '';
  if (ok) {
    post({ type: 'progress', percent: 100 });
    if (task === 'info') {
      const detected = esptool.chipFromOutput(result.output);
      if (detected) {
        state.chip = detected;
        if (extensionContext) persist(extensionContext);
        if (state.port) probedChipCache = { port: state.port, chip: detected };
        pushLog(`已识别芯片：${chipLabel(detected)}，后续烧录将使用该型号。`, 'success');
        const board = ((state.fqbn || '').split(':')[2] || '').toLowerCase();
        if (board) {
          const expected = boardToChip(board);
          if (expected !== detected) {
            pushLog(`注意：当前 FQBN「${state.fqbn}」对应的芯片为 ${chipLabel(expected)}，与实际芯片 ${chipLabel(detected)} 不匹配，构建烧录前请把 FQBN 改为 esp32:esp32:${detected}。`, 'warn');
          }
        }
      } else {
        pushLog('未能从输出中识别芯片型号。', 'warn');
      }
    } else {
      pushLog(task === 'flash' ? '烧录完成。' : 'Flash 擦除完成。', 'success');
    }
  } else if (result.stopped) {
    message = '任务已停止。';
    pushLog(message, 'warn');
  } else {
    const hint = esptool.diagnoseError(result.output) || `esptool 退出码 ${result.code}，请查看日志。`;
    message = hint;
    pushLog(hint, 'error');
  }
  post({ type: 'result', ok, task, message });
  post({ type: 'status', busy: false, task: null });
  if (!panelView) {
    if (ok) vscode.window.showInformationMessage(`ESP32 ${TASK_NAMES[task]}成功`);
    else vscode.window.showErrorMessage(`ESP32 ${TASK_NAMES[task]}失败：${message}`);
  }
  if (task === 'info' && ok) sendState();
  return ok;
}

let extensionContext = null;

async function rejectTask(task, message, skipLog) {
  if (!skipLog) pushLog(message, 'error');
  post({ type: 'result', ok: false, task, message });
  if (!panelView) vscode.window.showWarningMessage(message);
  return false;
}

async function installEsptool() {
  let python = null;
  for (const candidate of pythonCandidates()) {
    const res = await execCapture(candidate.exe, [...candidate.prefix, '-m', 'pip', '--version'], 10000);
    if (res.code === 0) {
      python = [candidate.exe, ...candidate.prefix].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ');
      break;
    }
  }
  if (!python) python = (config().get('pythonPath') || '').trim() || (process.platform === 'win32' ? 'python' : 'python3');
  const command = `${python} -m pip install --upgrade esptool`;
  const terminal = vscode.window.createTerminal({ name: '安装 esptool' });
  terminal.show();
  terminal.sendText(command, true);
  pushLog(`已在终端执行：${command}`, 'warn');
  pushLog('安装完成后请点击面板右上角的刷新按钮重新检测。', 'info');
}

function findArduinoSketchDir(root) {
  if (!fs.existsSync(root)) return null;
  if (fs.readdirSync(root).some((name) => name.toLowerCase().endsWith('.ino'))) return root;
  const src = path.join(root, 'src');
  if (fs.existsSync(src) && fs.readdirSync(src).some((name) => name.toLowerCase().endsWith('.ino'))) return root;
  return null;
}

function resolveArduinoCli() {
  const custom = (config().get('arduinoCliPath') || 'arduino-cli').trim();
  if (custom && custom !== 'arduino-cli') return custom;
  if (process.platform === 'win32') {
    const localCli = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'arduino-cli', 'arduino-cli.exe');
    if (fs.existsSync(localCli)) return localCli;
  }
  return 'arduino-cli';
}

function arduinoConfigFile() {
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || '', 'Arduino15', 'arduino-cli.yaml')
    : path.join(os.homedir(), '.arduino15', 'arduino-cli.yaml');
}

function runStreamTask(label, exe, args) {
  post({ type: 'status', busy: true, task: 'install', label });
  pushLog(`$ ${exe} ${args.join(' ')}`);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, cwd: workspaceCwd() });
    } catch (error) {
      pushLog(`启动失败：${error.message}`, 'error');
      resolve({ ok: false, code: -1, output: '' });
      return;
    }
    activeChild = child;
    let output = '';
    let buffer = '';
    const consume = (chunk) => {
      const text = stripAnsi(chunk.toString());
      output += text;
      buffer += text;
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (line) pushLog(line, /error|failed|fatal/i.test(line) ? 'error' : 'info');
      }
    };
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    child.on('error', (error) => {
      pushLog(`启动失败：${error.message}`, 'error');
      resolve({ ok: false, code: -1, output });
    });
    child.on('close', (code) => {
      const rest = buffer.trim();
      if (rest) pushLog(rest);
      resolve({ ok: code === 0 && !stopping, code, output });
    });
  });
}

function hashFile(file) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', () => resolve(''));
  });
}

async function downloadArduinoCli() {
  if (process.platform !== 'win32') return null;
  const destDir = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'arduino-cli');
  const exe = path.join(destDir, 'arduino-cli.exe');
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(destDir, { recursive: true });
  const zip = path.join(os.tmpdir(), `arduino-cli-${Date.now()}.zip`);
  const url = 'https://downloads.arduino.cc/arduino-cli/arduino-cli_latest_Windows_64bit.zip';
  const download = await runStreamTask('下载 Arduino CLI', 'curl.exe', ['-s', '-L', '--fail', '-o', zip, url]);
  if (!download.ok || !fs.existsSync(zip)) return null;
  const extract = await runStreamTask('解压 Arduino CLI', 'powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${destDir}' -Force`]);
  try {
    fs.unlinkSync(zip);
  } catch (error) {
    // 临时压缩包删除失败不影响安装结果
  }
  return extract.ok && fs.existsSync(exe) ? exe : null;
}

// 官方核心包工具链托管在 GitHub，访问失败时改从 dl.espressif.com 镜像预下载到 Arduino 缓存目录
async function prefetchCoreWithMirror(coreId) {
  const arduinoDir = path.dirname(arduinoConfigFile());
  const indexFile = path.join(arduinoDir, 'package_esp32_index.json');
  if (!fs.existsSync(indexFile)) return false;
  let index;
  try {
    index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  } catch (error) {
    return false;
  }
  const pkg = (index.packages || []).find((p) => p.name === coreId.split(':')[0]);
  if (!pkg || !pkg.platforms || !pkg.platforms.length) return false;
  const platform = pkg.platforms[0];
  const host = process.platform === 'win32'
    ? 'x86_64-mingw32'
    : process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'arm64-apple-darwin' : 'x86_64-apple-darwin')
      : 'x86_64-pc-linux-gnu';
  const staging = path.join(arduinoDir, 'staging', 'packages');
  fs.mkdirSync(staging, { recursive: true });
  const items = [{ file: platform.archiveFileName, url: platform.url, checksum: platform.checksum, size: Number(platform.size) }];
  for (const dep of platform.toolsDependencies || []) {
    const tool = (pkg.tools || []).find((t) => t.name === dep.name && t.version === dep.version);
    if (!tool) continue;
    const sys = tool.systems.find((s) => s.host === host) || (process.platform === 'win32' ? tool.systems.find((s) => s.host === 'i686-mingw32') : null);
    if (sys) items.push({ file: sys.archiveFileName, url: sys.url, checksum: sys.checksum, size: Number(sys.size) });
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const target = path.join(staging, item.file);
    const expected = String(item.checksum || '').replace(/^SHA-256:/i, '').toLowerCase();
    if (fs.existsSync(target) && (await hashFile(target)) === expected) {
      pushLog(`[${i + 1}/${items.length}] 已缓存 ${item.file}`, 'info');
      continue;
    }
    const url = String(item.url).replace(/^https:\/\/github\.com\//, 'https://dl.espressif.com/github_assets/');
    pushLog(`[${i + 1}/${items.length}] 下载 ${item.file}（${(item.size / 1048576).toFixed(1)} MB）…`, 'info');
    const download = await runStreamTask(`下载 ${item.file}`, 'curl.exe', ['-s', '-L', '--fail', '-m', '1200', '-o', target, url]);
    if (!download.ok || (await hashFile(target)) !== expected) {
      pushLog(`下载或校验失败：${item.file}`, 'error');
      return false;
    }
  }
  return true;
}

async function installArduinoEnv() {
  if (busy) return;
  busy = true;
  currentTask = 'install';
  stopping = false;
  updateStatusBar('$(sync~spin) ESP32 安装编译环境中');
  post({ type: 'status', busy: true, task: 'install', label: '检查编译环境' });
  try {
    let cli = resolveArduinoCli();
    const version = await execCapture(cli, ['version'], 15000);
    if (version.code !== 0) {
      pushLog('未检测到 arduino-cli，开始自动下载安装…', 'warn');
      const downloaded = await downloadArduinoCli();
      if (!downloaded) throw new Error('Arduino CLI 下载失败，请检查网络，或在设置 esp32Flasher.arduinoCliPath 中手动指定 arduino-cli 路径。');
      cli = downloaded;
      pushLog(`Arduino CLI 已安装：${cli}`, 'success');
    }
    const coreInstalled = (output) => output.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === ESP32_CORE_ID);
    const cores = await execCapture(cli, ['core', 'list'], 20000);
    if (cores.code === 0 && coreInstalled(cores.output)) {
      pushLog('Arduino CLI 与 esp32:esp32 核心包已安装，编译环境就绪，无需重复安装。', 'success');
      post({ type: 'result', ok: true, task: 'install', message: '编译环境已就绪' });
    } else {
      const configFile = arduinoConfigFile();
      if (!fs.existsSync(configFile)) await runStreamTask('初始化 Arduino CLI 配置', cli, ['config', 'init']);
      const configText = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
      if (!configText.includes('package_esp32_index.json')) {
        await runStreamTask('添加 ESP32 开发板索引', cli, ['config', 'add', 'board_manager.additional_urls', ESP32_INDEX_URL]);
      }
      const indexRes = await runStreamTask('更新开发板索引', cli, ['core', 'update-index']);
      if (!indexRes.ok) throw new Error('更新 ESP32 开发板索引失败，请检查网络。');
      let installRes = await runStreamTask('安装 esp32:esp32 核心包', cli, ['core', 'install', ESP32_CORE_ID]);
      if (!installRes.ok) {
        pushLog('官方下载源失败，改用 Espressif 镜像预下载工具链后重试…', 'warn');
        const prefetched = await prefetchCoreWithMirror(ESP32_CORE_ID);
        if (!prefetched) throw new Error('esp32:esp32 核心包安装失败，请查看上方日志。');
        installRes = await runStreamTask('安装 esp32:esp32 核心包（镜像缓存）', cli, ['core', 'install', ESP32_CORE_ID]);
        if (!installRes.ok) throw new Error('esp32:esp32 核心包安装失败，请查看上方日志。');
      }
      pushLog('编译环境安装完成，现在可以构建并烧录了。', 'success');
      post({ type: 'result', ok: true, task: 'install', message: '编译环境安装完成' });
    }
  } catch (error) {
    pushLog(`自动安装失败：${error.message}`, 'error');
    post({ type: 'result', ok: false, task: 'install', message: error.message });
  } finally {
    activeChild = null;
    busy = false;
    currentTask = null;
    stopping = false;
    projectCache = null;
    coreListCache = null;
    updateStatusBar('$(circuit-board) ESP32');
    post({ type: 'status', busy: false, task: null });
    sendState();
  }
}

function detectBuildTool(root) {
  if (fs.existsSync(path.join(root, 'platformio.ini'))) return 'platformio';
  const cmakeFile = path.join(root, 'CMakeLists.txt');
  const hasIdfFiles = fs.existsSync(path.join(root, 'sdkconfig')) || fs.existsSync(path.join(root, 'sdkconfig.defaults'));
  const cmakeIsIdf = fs.existsSync(cmakeFile) && /idf/i.test(fs.readFileSync(cmakeFile, 'utf8'));
  if (hasIdfFiles || cmakeIsIdf) return 'idf';
  if (findArduinoSketchDir(root)) return 'arduino';
  return null;
}

// 工程根目录解析：优先用面板手动选择的文件夹，其次用当前编辑器工作区
function getProjectRoot() {
  if (state.projectDir) return { root: state.projectDir, source: 'selected' };
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length) return { root: folders[0].uri.fsPath, source: 'workspace' };
  return null;
}

// 烧录前工程预检：识别工程类型、校验结构合法性与工具链，全部通过才允许烧录
async function inspectProject(force = false) {
  const current = getProjectRoot();
  if (!current) {
    return { opened: false, type: null, valid: false, dir: '', label: '', problems: ['未指定工程文件夹：请点击「浏览工程文件夹」选择，或在编辑器中「文件 → 打开文件夹」打开工程。'] };
  }
  const root = current.root;
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { opened: true, type: null, valid: false, dir: root, source: current.source, label: '', problems: [`工程文件夹不存在：${root}，请重新点击「浏览工程文件夹」选择。`] };
  }
  const fqbn = state.fqbn || config().get('arduinoFqbn') || 'esp32:esp32:esp32';
  const key = `${root}|${fqbn}`;
  if (!force && projectCache && projectCache.key === key) return projectCache.value;

  const type = detectBuildTool(root);
  const problems = [];
  let label = '';
  if (!type) {
    problems.push('未识别到工程：当前文件夹中没有 platformio.ini（PlatformIO）、sdkconfig / CMakeLists.txt（ESP-IDF）或 .ino（Arduino）文件。');
  } else if (type === 'arduino') {
    const dirName = path.basename(root);
    const inoDir = fs.readdirSync(root).some((name) => name.toLowerCase().endsWith('.ino')) ? root : path.join(root, 'src');
    const inoFile = fs.existsSync(inoDir) ? fs.readdirSync(inoDir).find((name) => name.toLowerCase().endsWith('.ino')) : undefined;
    const inoName = inoFile ? inoFile.replace(/\.ino$/i, '') : '';
    label = inoName ? `Arduino 工程 ${inoName}.ino` : 'Arduino 工程';
    if (!inoFile || inoName !== dirName) {
      problems.push(`工程结构不符合 Arduino 规范：文件夹名「${dirName}」必须与 .ino 主文件名完全一致${inoFile ? `（当前是 ${inoName}.ino）` : ''}，请把两者改成相同名字。`);
    }
    const cli = resolveArduinoCli();
    // 核心列表 30 秒内复用，避免每次修改 FQBN 都等待 arduino-cli 冷启动
    let res;
    if (coreListCache && Date.now() - coreListCache.time < 30000) {
      res = { code: 0, output: coreListCache.output };
    } else {
      res = await execCapture(cli, ['core', 'list'], 20000);
      if (res.code === 0) coreListCache = { time: Date.now(), output: res.output };
    }
    if (res.code !== 0) {
      problems.push(`无法执行 arduino-cli（${cli}）：请确认已安装，或在设置 esp32Flasher.arduinoCliPath 中指定路径。`);
    } else {
      const parts = fqbn.split(':').filter(Boolean);
      if (parts.length < 3) {
        problems.push(`FQBN「${fqbn}」格式无效：应形如 esp32:esp32:esp32（核心:架构:板型）。`);
      } else {
        const coreId = `${parts[0]}:${parts[1]}`;
        const installed = res.output.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === coreId);
        if (!installed) problems.push(`FQBN「${fqbn}」对应的开发板核心 ${coreId} 尚未安装：请点击「自动安装编译环境」一键安装，或在终端执行 arduino-cli core install ${coreId}。`);
      }
    }
  } else if (type === 'platformio') {
    label = 'PlatformIO 工程';
  } else {
    label = 'ESP-IDF 工程';
  }

  const value = { opened: true, type, valid: problems.length === 0, label, problems, dir: root, source: current.source };
  projectCache = { key, value };
  return value;
}

async function buildAndFlash(selectedTool) {
  if (busy) {
    const message = '当前有任务正在执行，请等待完成或先停止后再构建并烧录。';
    pushLog(message, 'warn');
    post({ type: 'result', ok: false, task: 'build', message });
    return;
  }
  const current = getProjectRoot();
  if (!current) {
    const message = '未指定工程文件夹：请在面板中点击「浏览工程文件夹」选择，或在编辑器中打开工程文件夹。';
    pushLog(message, 'error');
    post({ type: 'result', ok: false, task: 'build', message });
    if (!panelView) vscode.window.showWarningMessage(message);
    return;
  }
  const root = current.root;
  const inspection = await inspectProject(true);
  if (!inspection.valid) {
    for (const problem of inspection.problems) pushLog(`工程检测未通过：${problem}`, 'error');
    post({ type: 'result', ok: false, task: 'build', message: inspection.problems[0] });
    if (!panelView) vscode.window.showWarningMessage(`工程检测未通过：${inspection.problems[0]}`);
    return;
  }
  pushLog(`工程检测通过：${inspection.label}`, 'success');
  const tool = selectedTool && selectedTool !== 'auto' ? selectedTool : inspection.type;
  const cfg = config();
  let cmd;
  let name;
  if (tool === 'platformio') {
    name = 'PlatformIO 构建烧录';
    cmd = `${cfg.get('platformioPath') || 'pio'} run -t upload`;
    if (state.port) cmd += ` --upload-port ${state.port}`;
  } else if (tool === 'idf') {
    name = 'ESP-IDF 构建烧录';
    cmd = cfg.get('idfPyPath') || 'idf.py';
    if (state.port) cmd += ` -p ${state.port}`;
    cmd += ` -b ${state.baud} flash`;
  } else {
    name = 'Arduino 构建烧录';
    if (!state.port) {
      const message = '使用 Arduino CLI 烧录前请先在面板中选择串口。';
      pushLog(message, 'error');
      post({ type: 'result', ok: false, task: 'build', message });
      if (!panelView) vscode.window.showWarningMessage(message);
      return;
    }
    const sketchDir = findArduinoSketchDir(root);
    const fqbn = state.fqbn || cfg.get('arduinoFqbn') || 'esp32:esp32:esp32';
    // 先探测实际芯片并校验 FQBN，避免固件与开发板型号不匹配
    const actualChip = await probeChip();
    if (actualChip) {
      const board = (fqbn.split(':')[2] || 'esp32').toLowerCase();
      const expected = boardToChip(board);
      if (expected !== actualChip) {
        const message = `开发板芯片为 ${chipLabel(actualChip)}，但 FQBN「${fqbn}」对应的芯片为 ${chipLabel(expected)}，两者不匹配。请把面板中的 FQBN 改为 esp32:esp32:${actualChip} 后重试。`;
        pushLog(`构建烧录已拦截：${message}`, 'error');
        post({ type: 'result', ok: false, task: 'build', message });
        if (!panelView) vscode.window.showWarningMessage(message);
        return;
      }
    }
    let cli = resolveArduinoCli();
    if (/\s/.test(cli) && !/^".*"$/.test(cli)) cli = `"${cli}"`;
    cmd = `${cli} compile -u -p ${state.port} --fqbn ${fqbn} "${sketchDir}"`;
  }
  const terminal = vscode.window.createTerminal({ name, cwd: root });
  terminal.show();
  terminal.sendText(cmd, true);
  pushLog(`已在终端执行（${name}）：${cmd}`, 'info');
}

class FlasherViewProvider {
  constructor(context) {
    this.context = context;
  }

  resolveWebviewView(webviewView) {
    panelView = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(__dirname, 'media'))]
    };
    webviewView.webview.html = renderHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((message) => {
      handleMessage(message, this.context).catch((error) => {
        pushLog(`内部错误：${error && error.message ? error.message : error}`, 'error');
      });
    });
    webviewView.onDidDispose(() => {
      if (panelView === webviewView) panelView = null;
    });
  }
}

function activate(context) {
  extensionContext = context;
  loadState(context);

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'esp32Flasher.openPanel';
  updateStatusBar('$(circuit-board) ESP32');
  statusBar.show();
  context.subscriptions.push(statusBar);

  context.subscriptions.push(vscode.window.registerWebviewViewProvider('esp32Flasher.panel', new FlasherViewProvider(context), {
    webviewOptions: { retainContextWhenHidden: true }
  }));

  const register = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  register('esp32Flasher.openPanel', () => vscode.commands.executeCommand('workbench.view.extension.esp32Flasher'));
  register('esp32Flasher.flash', () => runTask('flash'));
  register('esp32Flasher.erase', () => runTask('erase'));
  register('esp32Flasher.chipInfo', () => runTask('info'));
  register('esp32Flasher.buildAndFlash', () => buildAndFlash('auto'));
  register('esp32Flasher.installEsptool', () => installEsptool());
  register('esp32Flasher.installArduinoEnv', () => installArduinoEnv());

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('esp32Flasher')) {
      esptoolCache = null;
      sendState(true);
    }
  }));
}

function deactivate() {
  killProcessTree(activeChild);
  extensionContext = null;
}

module.exports = { activate, deactivate };
