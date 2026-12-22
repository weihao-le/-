'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');

const root = path.join(__dirname, '..');
const venvPython = process.env.ESP32_TEST_PYTHON || path.join(os.tmpdir(), 'esp32-flasher-test-venv', 'Scripts', 'python.exe');
const skip = !fs.existsSync(venvPython);

const configValues = {
  pythonPath: venvPython,
  esptoolPath: '',
  platformioPath: 'pio',
  idfPyPath: 'idf.py',
  arduinoCliPath: 'arduino-cli',
  arduinoFqbn: 'esp32:esp32:esp32'
};
const posted = [];
const terminalCalls = [];
const registeredCommands = {};
let receiveMessage = null;
let providerRef = null;
let nextDialog = [];

const vscodeStub = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: {
    file: (p) => ({ fsPath: p, toString: () => p }),
    joinPath: (base, ...parts) => {
      const p = path.join(base.fsPath, ...parts);
      return { fsPath: p, toString: () => p };
    }
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (key, fallback) => (key in configValues ? configValues[key] : fallback) }),
    onDidChangeConfiguration: () => ({ dispose() {} })
  },
  commands: {
    registerCommand: (id, handler) => {
      registeredCommands[id] = handler;
      return { dispose() {} };
    },
    executeCommand: async () => undefined
  },
  window: {
    createStatusBarItem: () => ({ show() {}, text: '', tooltip: '', command: '' }),
    registerWebviewViewProvider: (id, provider) => {
      providerRef = provider;
      return { dispose() {} };
    },
    showOpenDialog: async () => nextDialog,
    showInformationMessage: () => undefined,
    showWarningMessage: () => undefined,
    showErrorMessage: () => undefined,
    createTerminal: (options) => ({
      name: options.name,
      show() {},
      sendText(command) { terminalCalls.push({ name: options.name, command }); }
    })
  }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.apply(this, arguments);
};
const extension = require(path.join(root, 'extension.js'));

function memento() {
  const map = new Map();
  return {
    get: (key, fallback) => (map.has(key) ? map.get(key) : fallback),
    update: (key, value) => { map.set(key, value); }
  };
}

async function waitFor(predicate, label, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const hit = posted.find(predicate);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待消息超时：${label}`);
}

test('扩展端到端冒烟测试（真实 esptool 检测 + 模拟 esptool 烧录）', { skip }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-flasher-smoke-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: projectDir } }];
  for (const name of ['bootloader.bin', 'partition-table.bin', 'app.bin']) {
    fs.writeFileSync(path.join(tmpDir, name), Buffer.alloc(16, 1));
  }

  const context = {
    subscriptions: [],
    globalState: memento(),
    workspaceState: memento()
  };
  extension.activate(context);
  assert.ok(providerRef, 'WebviewViewProvider 已注册');
  assert.ok(registeredCommands['esp32Flasher.flash']);
  assert.ok(registeredCommands['esp32Flasher.erase']);
  assert.ok(registeredCommands['esp32Flasher.chipInfo']);
  assert.ok(registeredCommands['esp32Flasher.buildAndFlash']);

  const view = {
    webview: {
      options: null,
      html: '',
      cspSource: 'vscode-webview:',
      asWebviewUri: (uri) => uri,
      postMessage: (message) => {
        posted.push(message);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (callback) => {
        receiveMessage = callback;
        return { dispose() {} };
      }
    },
    onDidDispose: () => ({ dispose() {} })
  };
  providerRef.resolveWebviewView(view);
  assert.match(view.webview.html, /ESP32 烧录/);
  assert.match(view.webview.html, /Content-Security-Policy/);
  assert.match(view.webview.html, /main\.js/);
  assert.match(view.webview.html, /style\.css/);
  assert.match(view.webview.html, /installEnvBtn/);
  assert.ok(!view.webview.html.includes('{{'), '模板占位符应全部替换');
  assert.strictEqual(view.webview.options.enableScripts, true);

  // 真实 esptool 检测
  receiveMessage({ type: 'ready' });
  const ready = await waitFor((m) => m.type === 'state' && m.payload.esptool && m.payload.esptool.found, '真实 esptool 检测');
  assert.strictEqual(ready.payload.esptool.version, '5.7.0');
  assert.ok(Array.isArray(ready.payload.ports));
  assert.strictEqual(ready.payload.chips.length, 11);

  // 校验：未添加固件时拒绝烧录
  posted.length = 0;
  receiveMessage({ type: 'flash' });
  const noFile = await waitFor((m) => m.type === 'result' && m.task === 'flash', '未添加固件校验');
  assert.strictEqual(noFile.ok, false);
  assert.match(noFile.message, /请先添加/);

  // 切换为模拟 esptool 并选择端口/芯片/波特率
  configValues.esptoolPath = path.join(__dirname, 'fake_esptool.py');
  posted.length = 0;
  receiveMessage({ type: 'refresh' });
  await waitFor((m) => m.type === 'state' && m.payload.esptool.found && m.payload.esptool.version === '5.3.0', '模拟 esptool 检测');
  receiveMessage({ type: 'update', patch: { port: 'COM9', chip: 'esp32s3', baud: 460800 } });

  // 添加固件并自动推断地址
  nextDialog = ['bootloader.bin', 'partition-table.bin', 'app.bin'].map((name) => ({ fsPath: path.join(tmpDir, name) }));
  posted.length = 0;
  receiveMessage({ type: 'addFiles' });
  const withFiles = await waitFor((m) => m.type === 'state' && m.payload.files.length === 3, '添加固件');
  assert.deepStrictEqual(withFiles.payload.files.map((f) => f.address), ['0x0', '0x8000', '0x10000']);
  assert.strictEqual(withFiles.payload.port, 'COM9');
  assert.strictEqual(withFiles.payload.baud, 460800);

  // 手动修改地址后烧录
  receiveMessage({ type: 'update', index: 0, patch: { address: '0x1000' } });
  posted.length = 0;
  receiveMessage({ type: 'flash' });
  const flashResult = await waitFor((m) => m.type === 'result' && m.task === 'flash', '烧录结果');
  assert.strictEqual(flashResult.ok, true, `烧录应成功：${flashResult.message}`);
  const commandLog = posted.find((m) => m.type === 'log' && m.line.text.startsWith('$ '));
  assert.ok(commandLog, '应输出执行的命令');
  assert.match(commandLog.line.text, /write-flash 0x1000 .*bootloader\.bin 0x8000 .*partition-table\.bin 0x10000 .*app\.bin$/);
  assert.match(commandLog.line.text, /--chip esp32s3 --port COM9 --baud 460800/);
  const percents = posted.filter((m) => m.type === 'progress').map((m) => m.percent);
  assert.ok(percents.includes(25) && percents.includes(75), `应解析进度：${percents.join(',')}`);
  assert.ok(posted.some((m) => m.type === 'log' && /烧录完成/.test(m.line.text)));

  // 读取芯片信息并自动更新芯片型号
  receiveMessage({ type: 'update', patch: { chip: 'auto' } });
  posted.length = 0;
  receiveMessage({ type: 'chipInfo' });
  const infoResult = await waitFor((m) => m.type === 'result' && m.task === 'info', '芯片信息结果');
  assert.strictEqual(infoResult.ok, true);
  const stateAfterInfo = await waitFor((m) => m.type === 'state' && m.payload.chip === 'esp32s3', '自动更新芯片型号');
  assert.ok(stateAfterInfo);
  assert.ok(posted.some((m) => m.type === 'log' && /已识别芯片：ESP32-S3/.test(m.line.text)));
  // FQBN（默认 esp32:esp32:esp32）与识别出的 S3 不匹配时应给出修正提示
  assert.ok(posted.some((m) => m.type === 'log' && /请把 FQBN 改为 esp32:esp32:esp32s3/.test(m.line.text)), 'FQBN 不匹配提示');

  // 擦除 Flash
  posted.length = 0;
  receiveMessage({ type: 'erase' });
  const eraseResult = await waitFor((m) => m.type === 'result' && m.task === 'erase', '擦除结果');
  assert.strictEqual(eraseResult.ok, true);
  const eraseLog = posted.find((m) => m.type === 'log' && m.line.text.startsWith('$ '));
  assert.match(eraseLog.line.text, /erase-flash$/);

  // 空工程点击“构建并烧录”时应预检拦截，不打开终端
  posted.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  await waitFor((m) => m.type === 'log' && /未识别到工程/.test(m.line.text), '空工程提示');
  assert.strictEqual(terminalCalls.length, 0);

  // 未选择串口时读取芯片信息应给出明确提示
  receiveMessage({ type: 'update', patch: { port: '' } });
  posted.length = 0;
  receiveMessage({ type: 'chipInfo' });
  const noPort = await waitFor((m) => m.type === 'result' && m.task === 'info' && m.ok === false, '无串口提示');
  assert.match(noPort.message, /请先选择串口/);
  receiveMessage({ type: 'update', patch: { port: 'COM9' } });

  // 安装 esptool：探测到可用 Python 后在终端执行 pip 安装
  posted.length = 0;
  receiveMessage({ type: 'installEsptool' });
  await waitFor((m) => m.type === 'log' && /已在终端执行/.test(m.line.text), '安装 esptool 命令');
  assert.strictEqual(terminalCalls.at(-1).command, `${venvPython} -m pip install --upgrade esptool`);

  // 自动安装编译环境：本机已装 Arduino CLI 与 esp32:esp32 核心包时直接提示就绪
  const localCli = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'arduino-cli', 'arduino-cli.exe');
  if (fs.existsSync(localCli)) {
    posted.length = 0;
    receiveMessage({ type: 'installEnv' });
    const envResult = await waitFor((m) => m.type === 'result' && m.task === 'install', '编译环境检查结果', 30000);
    assert.strictEqual(envResult.ok, true, `编译环境应就绪：${envResult.message}`);
    assert.ok(posted.some((m) => m.type === 'log' && /编译环境就绪/.test(m.line.text)));
  }
});

test('构建并烧录命令生成', { skip }, async () => {
  // 复用上一个测试的激活状态：单文件顺序执行，activate 仅调用一次
  terminalCalls.length = 0;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-flasher-build-'));
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: tmpDir } }];

  // 工程文件夹不存在时应提示而不是抛异常
  nextDialog = [{ fsPath: path.join(tmpDir, 'ghost-project') }];
  posted.length = 0;
  receiveMessage({ type: 'pickProjectDir' });
  const ghostState = await waitFor((m) => m.type === 'state' && m.payload.project && m.payload.project.problems.some((p) => /工程文件夹不存在/.test(p)), '不存在的工程文件夹提示');
  assert.ok(ghostState);
  receiveMessage({ type: 'clearProjectDir' });
  await waitFor((m) => m.type === 'state' && m.payload.project && m.payload.project.dir === tmpDir, '恢复使用工作区文件夹');

  fs.writeFileSync(path.join(tmpDir, 'platformio.ini'), '[env:esp32dev]\nplatform = espressif32\n');
  posted.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  await waitFor((m) => m.type === 'log' && /已在终端执行/.test(m.line.text), 'PlatformIO 命令');
  assert.strictEqual(terminalCalls.at(-1).command, 'pio run -t upload --upload-port COM9');
  assert.match(terminalCalls.at(-1).name, /PlatformIO/);

  fs.unlinkSync(path.join(tmpDir, 'platformio.ini'));
  fs.writeFileSync(path.join(tmpDir, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32s3"\n');
  posted.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  await waitFor((m) => m.type === 'log' && /已在终端执行.*ESP-IDF/.test(m.line.text), 'ESP-IDF 命令');
  assert.strictEqual(terminalCalls.at(-1).command, 'idf.py -p COM9 -b 460800 flash');

  fs.unlinkSync(path.join(tmpDir, 'sdkconfig'));
  receiveMessage({ type: 'update', patch: { fqbn: 'esp32:esp32:esp32s3' } });

  // 预检：.ino 文件名与文件夹名不一致时应拦截，不生成命令
  fs.writeFileSync(path.join(tmpDir, 'Blink.ino'), 'void setup(){}\nvoid loop(){}\n');
  // FQBN 少于三段时预检应判定格式无效
  receiveMessage({ type: 'update', patch: { fqbn: 'esp32:esp32' } });
  const badFqbn = await waitFor((m) => m.type === 'state' && m.payload.project && m.payload.project.problems.some((p) => /格式无效/.test(p)), 'FQBN 格式校验');
  assert.ok(badFqbn);
  receiveMessage({ type: 'update', patch: { fqbn: 'esp32:esp32:esp32s3' } });
  posted.length = 0;
  terminalCalls.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  const rejected = await waitFor((m) => m.type === 'result' && m.task === 'build' && m.ok === false, '不一致工程被拦截');
  assert.match(rejected.message, /必须与 \.ino 主文件名完全一致/);
  assert.strictEqual(terminalCalls.length, 0);

  // 改成与文件夹同名后预检通过，生成 arduino-cli 命令
  fs.unlinkSync(path.join(tmpDir, 'Blink.ino'));
  const sketchName = path.basename(tmpDir);
  fs.writeFileSync(path.join(tmpDir, `${sketchName}.ino`), 'void setup(){}\nvoid loop(){}\n');

  // FQBN 与实际芯片（模拟 esptool 报 ESP32-S3）不匹配时应拦截并给出正确 FQBN
  receiveMessage({ type: 'update', patch: { fqbn: 'esp32:esp32:esp32' } });
  posted.length = 0;
  terminalCalls.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  const chipMismatch = await waitFor((m) => m.type === 'result' && m.task === 'build' && m.ok === false && /两者不匹配/.test(m.message || ''), 'FQBN 芯片不匹配拦截');
  assert.match(chipMismatch.message, /esp32:esp32:esp32s3/);
  assert.strictEqual(terminalCalls.length, 0);

  // 改回与芯片匹配的 FQBN 后正常生成命令
  receiveMessage({ type: 'update', patch: { fqbn: 'esp32:esp32:esp32s3' } });
  posted.length = 0;
  terminalCalls.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  await waitFor((m) => m.type === 'log' && /已在终端执行.*Arduino/.test(m.line.text), 'Arduino 命令');
  const arduinoCmd = terminalCalls.at(-1).command;
  assert.match(arduinoCmd, /arduino-cli(\.exe)?"? compile -u -p COM9 --fqbn esp32:esp32:esp32s3 /);
  assert.ok(arduinoCmd.endsWith(`"${tmpDir}"`), `Arduino 命令应包含工程目录：${arduinoCmd}`);

  // Arduino 烧录缺少串口时应明确失败并提示
  receiveMessage({ type: 'update', patch: { port: '' } });
  posted.length = 0;
  terminalCalls.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  const noPortBuild = await waitFor((m) => m.type === 'result' && m.task === 'build' && m.ok === false && /请先在面板中选择串口/.test(m.message || ''), 'Arduino 缺串口提示');
  assert.ok(noPortBuild);
  assert.strictEqual(terminalCalls.length, 0);
  receiveMessage({ type: 'update', patch: { port: 'COM9' } });

  // 手动选择工程文件夹：即使编辑器没有打开任何工作区，也能识别并生成命令
  vscodeStub.workspace.workspaceFolders = [];
  const selDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-flasher-pick-'));
  const selName = path.basename(selDir);
  fs.writeFileSync(path.join(selDir, `${selName}.ino`), 'void setup(){}\nvoid loop(){}\n');
  nextDialog = [{ fsPath: selDir }];
  posted.length = 0;
  receiveMessage({ type: 'pickProjectDir' });
  const picked = await waitFor((m) => m.type === 'state' && m.payload.project && m.payload.project.valid, '手动选择文件夹后预检通过');
  assert.strictEqual(picked.payload.project.source, 'selected');
  assert.strictEqual(picked.payload.projectDir, selDir);
  posted.length = 0;
  terminalCalls.length = 0;
  receiveMessage({ type: 'buildFlash', tool: 'auto' });
  await waitFor((m) => m.type === 'log' && /已在终端执行.*Arduino/.test(m.line.text), '手动目录 Arduino 命令');
  assert.ok(terminalCalls.at(-1).command.endsWith(`"${selDir}"`), `应使用手动选择的目录：${terminalCalls.at(-1).command}`);

  // 清除手动选择后回到工作区模式（此处无工作区 → 预检提示未指定）
  posted.length = 0;
  receiveMessage({ type: 'clearProjectDir' });
  await waitFor((m) => m.type === 'state' && m.payload.project && !m.payload.project.opened, '清除后回到未指定状态');

  extension.deactivate();
});
