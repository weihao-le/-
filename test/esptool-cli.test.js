'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const esptool = require('../src/esptool');

const venvPython = process.env.ESP32_TEST_PYTHON || path.join(os.tmpdir(), 'esp32-flasher-test-venv', 'Scripts', 'python.exe');
const skip = !fs.existsSync(venvPython);

test('生成的写 Flash 参数能被真实 esptool v5 正确解析', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-flasher-cli-'));
  const bin = path.join(dir, 'app.bin');
  fs.writeFileSync(bin, Buffer.alloc(32, 0));
  const args = esptool.buildFlashArgs({
    major: 5,
    chip: 'esp32s3',
    port: 'COM253',
    baud: 921600,
    files: [{ file: bin, address: '0x10000' }]
  });
  const res = spawnSync(venvPython, ['-m', 'esptool', ...args], { encoding: 'utf8', timeout: 30000 });
  const output = `${res.stdout}\n${res.stderr}`;
  assert.ok(!/No such option|unexpected extra|Got unexpected extra|Usage:.*error/i.test(output), `esptool 认为参数有误：\n${output}`);
  assert.match(output, /could not open port|Failed to connect|Timed out|找不到|No such file/i, `应在打开端口阶段失败：\n${output}`);
});

const venvPython4 = process.env.ESP32_TEST_PYTHON_V4 || path.join(os.tmpdir(), 'esp32-flasher-test-venv4', 'Scripts', 'python.exe');

test('生成的 v4 参数能被真实 esptool v4 正确解析', { skip: !fs.existsSync(venvPython4) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-flasher-cli4-'));
  const bin = path.join(dir, 'firmware.bin');
  fs.writeFileSync(bin, Buffer.alloc(32, 0));
  const args = esptool.buildFlashArgs({ major: 4, chip: 'esp32', port: 'COM253', baud: 921600, files: [{ file: bin, address: '0x10000' }] });
  const res = spawnSync(venvPython4, ['-m', 'esptool', ...args], { encoding: 'utf8', timeout: 30000 });
  const output = `${res.stdout}\n${res.stderr}`;
  assert.ok(!/unrecognized arguments|error: argument|No such option|invalid choice/i.test(output), `esptool v4 认为参数有误：\n${output}`);
  assert.match(output, /could not open port|Failed to connect|Timed out/i, `应在打开端口阶段失败：\n${output}`);
});
