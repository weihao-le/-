'use strict';

const test = require('node:test');
const assert = require('node:assert');
const esptool = require('../src/esptool');

test('parseEsptoolVersion 解析 v4 与 v5 输出', () => {
  assert.deepStrictEqual(esptool.parseEsptoolVersion('esptool v5.7.0\n5.7.0'), {
    major: 5, minor: 7, patch: 0, raw: 'esptool v5.7.0'
  });
  assert.strictEqual(esptool.parseEsptoolVersion('esptool.py v4.8.1').major, 4);
  assert.strictEqual(esptool.parseEsptoolVersion('nothing here'), null);
});

test('buildFlashArgs 生成 v5 参数', () => {
  const args = esptool.buildFlashArgs({
    major: 5,
    chip: 'esp32s3',
    port: 'COM3',
    baud: 921600,
    files: [
      { file: 'boot.bin', address: '0x0' },
      { file: 'app.bin', address: '0X10000' }
    ]
  });
  assert.deepStrictEqual(args, [
    '--chip', 'esp32s3', '--port', 'COM3', '--baud', '921600',
    'write-flash', '0x0', 'boot.bin', '0x10000', 'app.bin'
  ]);
});

test('buildFlashArgs 生成 v4 参数并在自动芯片时省略 --chip', () => {
  const args = esptool.buildFlashArgs({
    major: 4,
    chip: 'auto',
    port: '/dev/ttyUSB0',
    baud: 115200,
    files: [{ file: 'merged.bin', address: '0x0' }]
  });
  assert.deepStrictEqual(args, ['--port', '/dev/ttyUSB0', '--baud', '115200', 'write_flash', '0x0', 'merged.bin']);
});

test('buildEraseArgs 与 buildChipInfoArgs 匹配不同主版本', () => {
  assert.deepStrictEqual(esptool.buildEraseArgs({ major: 5, chip: 'auto', port: 'COM4' }), ['--port', 'COM4', 'erase-flash']);
  assert.deepStrictEqual(esptool.buildEraseArgs({ major: 4, chip: 'esp32', port: 'COM4' }), ['--chip', 'esp32', '--port', 'COM4', 'erase_flash']);
  assert.deepStrictEqual(esptool.buildChipInfoArgs({ major: 5, chip: 'auto', port: 'COM4' }), ['--port', 'COM4', 'flash-id']);
  assert.deepStrictEqual(esptool.buildChipInfoArgs({ major: 4, chip: 'auto', port: 'COM4' }), ['--port', 'COM4', 'flash_id']);
});

test('guessOffset 根据文件名与芯片推断烧录地址', () => {
  assert.strictEqual(esptool.guessOffset('D:\\fw\\bootloader.bin', 'esp32'), '0x1000');
  assert.strictEqual(esptool.guessOffset('D:\\fw\\bootloader.bin', 'esp32s3'), '0x0');
  assert.strictEqual(esptool.guessOffset('/fw/partition-table.bin', 'esp32'), '0x8000');
  assert.strictEqual(esptool.guessOffset('/fw/boot_app0.bin', 'esp32'), '0xe000');
  assert.strictEqual(esptool.guessOffset('/fw/firmware.bin', 'esp32'), '0x10000');
  assert.strictEqual(esptool.guessOffset('/fw/firmware.bin', 'esp8266'), '0x0');
  assert.strictEqual(esptool.guessOffset('/fw/merged-firmware.bin', 'esp32'), '0x0');
  assert.strictEqual(esptool.guessOffset('/fw/app.bin', 'auto'), '0x10000');
});

test('parseProgress 解析进度百分比', () => {
  assert.strictEqual(esptool.parseProgress('Writing at 0x00010000... (25 %)'), 25);
  assert.strictEqual(esptool.parseProgress('Writing at 0x1000... (5 %)\rWriting at 0x2000... (40 %)'), 40);
  assert.strictEqual(esptool.parseProgress('Connecting...'), null);
});

test('chipFromOutput 从日志识别芯片型号', () => {
  assert.strictEqual(esptool.chipFromOutput('Chip is ESP32-S3 (QFN56) (revision v0.2)'), 'esp32s3');
  assert.strictEqual(esptool.chipFromOutput('Chip is ESP32-D0WD-V3 (revision 3.0)'), 'esp32');
  assert.strictEqual(esptool.chipFromOutput('Chip is ESP32-C3 (revision v0.4)'), 'esp32c3');
  assert.strictEqual(esptool.chipFromOutput('Detecting chip type... ESP8266'), 'esp8266');
  assert.strictEqual(esptool.chipFromOutput('Chip is ESP32-H2 (revision v1.0)'), 'esp32h2');
  assert.strictEqual(esptool.chipFromOutput('unknown output'), null);
});

test('diagnoseError 给出常见错误的中文提示', () => {
  assert.match(esptool.diagnoseError("could not open port 'COM9': PermissionError"), /占用/);
  assert.match(esptool.diagnoseError('Failed to connect to ESP32: Timed out waiting for packet header'), /BOOT/);
  assert.match(esptool.diagnoseError('ModuleNotFoundError: No module named esptool'), /安装 esptool/);
  assert.match(esptool.diagnoseError('Could not open file app.bin'), /找不到固件/);
  assert.strictEqual(esptool.diagnoseError('Wrote 1024 bytes'), null);
});

test('isValidAddress 校验十六进制地址', () => {
  assert.strictEqual(esptool.isValidAddress('0x10000'), true);
  assert.strictEqual(esptool.isValidAddress('10000'), true);
  assert.strictEqual(esptool.isValidAddress('0xzz'), false);
  assert.strictEqual(esptool.isValidAddress(''), false);
});
