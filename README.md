# ESP32 Flasher 烧录工具

在 VS Code 和 Trae（基于 VS Code 内核）中烧录 ESP32、ESP32-S2 / S3 / C2 / C3 / C5 / C6 / H2 / P4、ESP8266 等开发板的扩展插件。基于官方 `esptool`，提供图形化烧录面板，同时兼容 esptool v4 与 v5 的命令行差异。

## 功能

- **固件烧录**：支持多文件与烧录地址（如 bootloader `0x1000`、分区表 `0x8000`、应用 `0x10000`），根据文件名与芯片型号自动推断地址，可手动修改；实时显示烧录进度与日志。
- **擦除 Flash**：一键整片擦除。
- **读取芯片信息**：读取芯片型号与 Flash ID，识别到型号后自动写入芯片型号选择。
- **构建并烧录**：烧录前先做**工程预检**——识别工程文件夹的工程类型（PlatformIO `platformio.ini` / ESP-IDF `sdkconfig` / Arduino `.ino`）、校验 Arduino 文件夹名与 `.ino` 主文件名一致、确认 arduino-cli 可用且 FQBN 对应核心已安装，全部通过才执行烧录；**Arduino 构建前还会自动探测开发板实际芯片并校验 FQBN 匹配**（例如板子是 ESP32-S3 而 FQBN 填了 `esp32:esp32:esp32` 时会拦截并提示正确的 FQBN，同串口探测结果缓存），面板实时显示「✓ 工程检测通过 / ✗ 未通过原因」。**工程文件夹两种指定方式**：面板中点击「浏览工程文件夹」选择任意位置的目录（不依赖编辑器工作区），或直接使用当前打开的文件夹。通过后在集成终端执行 `pio run -t upload`、`idf.py flash` 或 `arduino-cli compile -u`；面板内可直接填写 Arduino 开发板 FQBN，Windows 下会自动定位 `%LOCALAPPDATA%\Programs\arduino-cli\arduino-cli.exe`。
- **环境探测**：依次尝试 `python -m esptool`、`esptool`、`esptool.py` 以及自定义路径，串口列表优先通过 `pyserial` 枚举，Windows 下带 PowerShell 兜底。
- **常用错误诊断**：端口占用、连接失败（提示 BOOT/EN 时序）、固件缺失、esptool 未安装等给出中文处理建议。
- **自动安装编译环境**：面板「自动安装编译环境（Arduino CLI + ESP32 核心包）」按钮 / 命令 `ESP32: 自动安装编译环境`——自动下载 Arduino CLI 到 `%LOCALAPPDATA%\Programs\arduino-cli\`、添加 ESP32 开发板索引、更新索引并安装 `esp32:esp32` 核心包；官方 GitHub 下载失败时自动改用 `dl.espressif.com` 镜像预取工具链并校验 SHA-256；已安装时直接提示就绪。
- 状态栏入口：随时显示当前任务进度，点击打开面板。

## 安装

需要本机已有 Python（3.8+）并安装 esptool（也可在面板提示条中点击「安装 esptool (pip)」由插件执行）：

```powershell
python -m pip install --upgrade esptool
```

插件本身零依赖、无需编译。

### Arduino CLI（编译 `.ino` 源码工程时需要）

插件面板提供「自动安装编译环境」按钮可一键完成下列所有步骤（下载 Arduino CLI → 配置索引 → 安装 `esp32:esp32` 核心包），已安装到 `%LOCALAPPDATA%\Programs\arduino-cli\arduino-cli.exe` 后自动识别。若需手动安装：

```powershell
arduino-cli config init
arduino-cli config add board_manager.additional_urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli core update-index
arduino-cli core install esp32:esp32
```

如本机访问 GitHub 较慢，可把核心包与工具链提前下载到 `%LOCALAPPDATA%\Arduino15\staging\packages\`（文件名与 SHA-256 与索引一致时 `core install` 会直接复用），下载源可用 `https://dl.espressif.com/github_assets/<原 github.com 路径>`。插件的自动安装已内置同样的镜像回退逻辑。

### VS Code

```powershell
code --install-extension out\esp32-flasher-0.6.0.vsix
```

### Trae

```powershell
& "D:\software\Trae CN\bin\trae-cn.cmd" --install-extension out\esp32-flasher-0.6.0.vsix
```

也可以在编辑器扩展面板右上角选择「从 VSIX 安装」。

## 使用

点击左侧活动栏的「ESP32 烧录」图标（或命令面板执行 `ESP32: 打开烧录面板`）：

1. 「设备连接」中选择串口、芯片型号（默认自动检测）、波特率（默认 921600）。
2. 「固件文件」中点击「添加固件」选择一个或多个 `.bin`，核对每个文件的烧录地址。
3. 点击「烧录」，面板显示进度与日志；完成后输出「烧录完成。」。
4. 需要整片擦除或确认芯片型号时，使用「擦除 Flash」「读取芯片信息」。

### 烧录源码工程（以红绿灯闪烁为例）

源码需要先编译成 `.bin`，插件通过「构建并烧录」调用本机工具链完成「编译 + 烧录」：

1. 用编辑器打开工程文件夹（例如同级的 `esp32-traffic-light`，里面是 `esp32-traffic-light.ino`），也可直接在面板点「浏览工程文件夹」选择任意位置的工程目录。
2. 在面板「设备连接」里选好串口；芯片不确定时先点「读取芯片信息」。
3. 若工程检测提示缺少 Arduino CLI 或 `esp32:esp32` 核心包，点击「自动安装编译环境」一键安装；装完状态变为「✓ 工程检测通过」。
4. 「构建并烧录」中工具选「自动识别工程类型」或「Arduino CLI」，Arduino 开发板 FQBN 默认 `esp32:esp32:esp32`（ESP32-S3 改 `esp32:esp32:esp32s3`，ESP32-C3 改 `esp32:esp32:esp32c3`）。
5. 点击「在终端中构建并烧录」，集成终端会执行 `arduino-cli compile -u -p <串口> --fqbn <FQBN> <工程目录>`，先编译再经 esptool 写入开发板；首次编译 ESP32 核心会稍慢。

首次烧录连接失败时：按住开发板 BOOT 键，短按 EN/RST 键后松开 BOOT，再点击烧录重试。

## 配置项

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `esp32Flasher.pythonPath` | 空 | Python 解释器路径，留空自动尝试 `python` / `python3` / `py` |
| `esp32Flasher.esptoolPath` | 空 | esptool 可执行文件或 `esptool.py` 路径，留空自动探测 |
| `esp32Flasher.platformioPath` | `pio` | PlatformIO CLI 路径 |
| `esp32Flasher.idfPyPath` | `idf.py` | ESP-IDF `idf.py` 路径 |
| `esp32Flasher.arduinoCliPath` | `arduino-cli` | Arduino CLI 路径，默认值时会自动探测 `%LOCALAPPDATA%\Programs\arduino-cli\arduino-cli.exe` |
| `esp32Flasher.arduinoFqbn` | `esp32:esp32:esp32` | Arduino CLI 默认 FQBN，面板中填写的 FQBN 优先 |

## 命令

- `ESP32: 打开烧录面板`
- `ESP32: 烧录固件`
- `ESP32: 擦除 Flash`
- `ESP32: 读取芯片信息`
- `ESP32: 构建并烧录`
- `ESP32: 安装 esptool (pip)`
- `ESP32: 自动安装编译环境 (Arduino CLI + ESP32 核心包)`

## 开发与打包

```powershell
# 运行单元测试与扩展冒烟测试
node --test

# 重新打包 VSIX
node scripts\build-vsix.js
```

目录结构：

```
esp32-flasher/
├─ extension.js          扩展入口：视图、命令、esptool 探测与进程管理
├─ src/esptool.js        纯函数：参数构造、版本解析、地址推断、错误诊断
├─ src/panel.html        烧录面板 HTML 模板
├─ media/                面板脚本、样式与活动栏图标
├─ test/                 单元测试、模拟 esptool 与扩展冒烟测试
└─ scripts/build-vsix.js VSIX 打包脚本
```

Trae 与 VS Code 共用同一套扩展 API 与 VSIX 格式，因此同一个安装包可直接在两端使用。
