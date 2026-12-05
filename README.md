# 自动续签一键安装器 (AutoRefreshInstaller)

面向普通用户的极简中文版 iOS 自签与免电脑自动续签一键桌面安装器。已将定制版通用 `AutoRefresher.ipa`（精简中文界面 SideStore，不含个人设备绑定）直接内置于安装器中。

## 核心特性

- **开箱即用**：内置 `AutoRefresher.ipa`，插上数据线即可全自动签名安装并自动生成写入该设备的 Remote Pairing / Lockdown 配对凭证，无需手动导出或导入配对文件。
- **Windows 前置驱动强检测（大陆可用）**：启动时自动检查 `usbmuxd` 与 Apple Mobile Device Service 状态；若缺失驱动会强制弹窗拦截并提供「**一键下载并安装苹果官方驱动（大陆直连）**」（苹果官方 CDN 直链）及「微软商店安装 Apple 设备」入口。
- **完整支持中文交互**：支持 Apple ID 登录、双重认证验证码弹窗、开发者证书上限清理弹窗以及清晰的中文错误提示。

## 使用方法

1. 前往本仓库 [Releases 页面](../../releases) 下载对应系统的安装包：
   - **Windows**：`AutoRefreshInstaller_*_x64-setup.exe`
   - **macOS**：`AutoRefreshInstaller_*_universal.dmg`
2. 连接 iPhone / iPad，解锁手机并信任此电脑（Windows 按顶部前置检测提示一键装好苹果官方驱动）。
3. 输入 Apple ID 与密码，点击「**一键安装到 iPhone**」。
4. 安装完成后，按界面提示在手机上信任开发者证书与开启开发者模式即可；后续续签只需先开启「StosVPN」或「LocalDevVPN」，再点「全部续签」。

## 致谢与许可

桌面核心基于开源项目 [iloader](https://github.com/nab138/iloader)（[idevice](https://github.com/jkcoxson/idevice) / [isideload](https://github.com/nab138/isideload)），内置移动端基于 [SideStore](https://github.com/SideStore/SideStore) 定制。沿用 MIT 协议开源，详见 [LICENSE](./LICENSE)。
