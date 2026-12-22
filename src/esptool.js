'use strict';

const path = require('path');

const CHIPS = [
  { value: 'auto', label: '自动检测' },
  { value: 'esp32', label: 'ESP32' },
  { value: 'esp32s2', label: 'ESP32-S2' },
  { value: 'esp32s3', label: 'ESP32-S3' },
  { value: 'esp32c2', label: 'ESP32-C2' },
  { value: 'esp32c3', label: 'ESP32-C3' },
  { value: 'esp32c5', label: 'ESP32-C5' },
  { value: 'esp32c6', label: 'ESP32-C6' },
  { value: 'esp32h2', label: 'ESP32-H2' },
  { value: 'esp32p4', label: 'ESP32-P4' },
  { value: 'esp8266', label: 'ESP8266' }
];

const BAUD_RATES = [921600, 460800, 115200];

function parseEsptoolVersion(text) {
  const m = String(text || '').match(/esptool(?:\.py)?\s+v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0), raw: m[0] };
}

function commonArgs({ chip, port, baud }) {
  const args = [];
  if (chip && chip !== 'auto') args.push('--chip', chip);
  if (port) args.push('--port', port);
  if (baud) args.push('--baud', String(baud));
  return args;
}

function isValidAddress(address) {
  return /^(0x)?[0-9a-f]+$/i.test(String(address || '').trim());
}

function buildFlashArgs({ major, chip, port, baud, files }) {
  const command = major >= 5 ? 'write-flash' : 'write_flash';
  const args = [...commonArgs({ chip, port, baud }), command];
  for (const item of files) {
    const raw = String(item.address || '').trim();
    const address = /^(0x)?[0-9a-f]+$/i.test(raw) ? '0x' + raw.replace(/^0x/i, '').toLowerCase() : raw;
    args.push(address, item.file);
  }
  return args;
}

function buildEraseArgs({ major, chip, port }) {
  return [...commonArgs({ chip, port }), major >= 5 ? 'erase-flash' : 'erase_flash'];
}

function buildChipInfoArgs({ major, chip, port }) {
  return [...commonArgs({ chip, port }), major >= 5 ? 'flash-id' : 'flash_id'];
}

function guessOffset(filePath, chip) {
  const name = path.basename(filePath).toLowerCase();
  if (/bootloader/.test(name)) return chip === 'esp32' ? '0x1000' : '0x0';
  if (/boot_app0|ota_data|otadata/.test(name)) return '0xe000';
  if (/partition/.test(name)) return '0x8000';
  if (/merged|full|all|combined/.test(name)) return '0x0';
  if (chip === 'esp8266') return '0x0';
  return '0x10000';
}

function parseProgress(text) {
  let percent = null;
  for (const m of String(text).matchAll(/\((\d+)\s*%\s*\)/g)) {
    percent = Number(m[1]);
  }
  return percent;
}

function chipFromOutput(text) {
  const s = String(text || '');
  const m = s.match(/Chip is (ESP[^\s(]+)/i) || s.match(/Detecting chip type\.+\s*(ESP[^\s(]+)/i);
  if (!m) return null;
  const normalized = m[1].toUpperCase().replace(/[^A-Z0-9]/g, '');
  const names = CHIPS.filter((c) => c.value !== 'auto')
    .map((c) => ({ value: c.value, key: c.label.toUpperCase().replace(/[^A-Z0-9]/g, '') }))
    .sort((a, b) => b.key.length - a.key.length);
  const hit = names.find((c) => normalized.startsWith(c.key));
  return hit ? hit.value : null;
}

function diagnoseError(text) {
  const s = String(text || '');
  if (/No module named ['"]?esptool|ModuleNotFoundError/i.test(s)) {
    return '未找到 esptool 模块，请先点击“安装 esptool”，或检查 Python 路径设置。';
  }
  if (/could not open port|Access is denied|PermissionError|Permission denied/i.test(s)) {
    return '无法打开串口：端口可能被其他程序占用（如串口监视器），或设备未连接。请关闭占用程序后重试。';
  }
  if (/Failed to connect to|Timed out waiting for packet|Failed to connect|Invalid head of packet/i.test(s)) {
    return '连接芯片失败：请确认数据线支持数据传输、端口选择正确；若仍失败，请按住开发板 BOOT 键并短按 EN/RST 后重试。';
  }
  if (/Could not open file|No such file or directory|does not exist/i.test(s)) {
    return '找不到固件文件，请确认文件仍然存在后重新选择。';
  }
  if (/MD5 of file does not match|hash of data verified/i.test(s) && /MD5 of file does not match/i.test(s)) {
    return '烧录校验失败：写入数据与固件不一致，请检查 Flash 参数或更换数据线后重试。';
  }
  return null;
}

module.exports = {
  CHIPS,
  BAUD_RATES,
  parseEsptoolVersion,
  commonArgs,
  isValidAddress,
  buildFlashArgs,
  buildEraseArgs,
  buildChipInfoArgs,
  guessOffset,
  parseProgress,
  chipFromOutput,
  diagnoseError
};
