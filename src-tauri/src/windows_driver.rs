use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Window};
use tokio::io::AsyncWriteExt;

use crate::error::AppError;

const APPLE_WIN64_DRIVER_URL: &str = "https://www.apple.com/itunes/download/win64";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsDriverStatus {
    pub is_windows: bool,
    pub ready: bool,
    pub usbmuxd_reachable: bool,
    pub service_installed: bool,
    pub service_running: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverDownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
    pub stage: String,
}

#[tauri::command]
pub async fn check_windows_driver() -> WindowsDriverStatus {
    #[cfg(not(target_os = "windows"))]
    {
        WindowsDriverStatus {
            is_windows: false,
            ready: true,
            usbmuxd_reachable: true,
            service_installed: true,
            service_running: true,
            message: "macOS 系统已内置 Apple 移动设备驱动".to_string(),
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let tcp_ok = matches!(
            tokio::time::timeout(
                Duration::from_millis(1200),
                tokio::net::TcpStream::connect("127.0.0.1:27015"),
            )
            .await,
            Ok(Ok(_))
        );
        let usbmuxd_reachable = tcp_ok || crate::device::get_usbmuxd().await.is_ok();

        let (sc_installed, sc_running) = match std::process::Command::new("sc")
            .args(["query", "Apple Mobile Device Service"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(out) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout);
                (true, text.contains("RUNNING"))
            }
            _ => (false, false),
        };

        let exe_exists = std::path::Path::new(
            r"C:\Program Files\Common Files\Apple\Mobile Device Support\AppleMobileDeviceService.exe",
        )
        .exists()
            || std::path::Path::new(
                r"C:\Program Files (x86)\Common Files\Apple\Mobile Device Support\AppleMobileDeviceService.exe",
            )
            .exists();

        let service_installed = sc_installed || exe_exists;
        let service_running = sc_running || usbmuxd_reachable;
        let ready = usbmuxd_reachable;

        let message = if ready {
            "Apple 移动设备服务已就绪，可以正常识别 iPhone / iPad".to_string()
        } else if service_installed && !service_running {
            "检测到系统已安装苹果驱动，但「Apple Mobile Device Service」服务未运行，请点击一键启动或重试。".to_string()
        } else {
            "未检测到 Apple 移动设备驱动（usbmuxd）。Windows 必须先安装苹果官方驱动才能连接并写入配对文件。".to_string()
        };

        WindowsDriverStatus {
            is_windows: true,
            ready,
            usbmuxd_reachable,
            service_installed,
            service_running,
            message,
        }
    }
}

#[tauri::command]
pub async fn start_apple_mobile_device_service() -> Result<(), AppError> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let status = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "Start-Process sc -ArgumentList 'start','\"Apple Mobile Device Service\"' -Verb RunAs -Wait",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| AppError::Misc(format!("启动苹果设备服务失败: {e}")))?;

        if !status.success() {
            return Err(AppError::Misc(
                "启动服务未获权限或失败，请确认管理员权限授权后重试".to_string(),
            ));
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn install_windows_apple_driver(
    handle: AppHandle,
    window: Window,
) -> Result<String, AppError> {
    let temp_dir = handle
        .path()
        .temp_dir()
        .map_err(|e| AppError::Filesystem("无法获取系统临时目录".into(), e.to_string()))?;

    let part_path = temp_dir.join("AppleDriver_iTunes64Setup.exe.part");
    let final_path = temp_dir.join("AppleDriver_iTunes64Setup.exe");

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(900))
        .build()
        .map_err(|e| AppError::Download(format!("初始化下载器失败: {e}")))?;

    let mut response = client
        .get(APPLE_WIN64_DRIVER_URL)
        .send()
        .await
        .map_err(|e| AppError::Download(format!("连接苹果官方下载服务器失败: {e}")))?;

    if !response.status().is_success() {
        return Err(AppError::Download(format!(
            "苹果官方下载返回异常状态 HTTP {}",
            response.status()
        )));
    }

    let total = response.content_length();
    let _ = window.emit(
        "driver-download-progress",
        DriverDownloadProgress {
            downloaded: 0,
            total,
            percent: total.map(|_| 0),
            stage: "downloading".to_string(),
        },
    );

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| AppError::Filesystem("创建临时安装包失败".into(), e.to_string()))?;

    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| AppError::Download(format!("下载驱动安装包中断: {e}")))?
    {
        file.write_all(&chunk)
            .await
            .map_err(|e| AppError::Filesystem("写入驱动文件失败".into(), e.to_string()))?;
        downloaded += chunk.len() as u64;

        if last_emit.elapsed() >= Duration::from_millis(150) {
            let percent = total.and_then(|t| {
                if t > 0 {
                    Some(((downloaded.saturating_mul(100)) / t).min(100) as u8)
                } else {
                    None
                }
            });
            let _ = window.emit(
                "driver-download-progress",
                DriverDownloadProgress {
                    downloaded,
                    total,
                    percent,
                    stage: "downloading".to_string(),
                },
            );
            last_emit = Instant::now();
        }
    }

    file.flush()
        .await
        .map_err(|e| AppError::Filesystem("刷新驱动文件缓冲区失败".into(), e.to_string()))?;
    drop(file);

    if final_path.exists() {
        let _ = tokio::fs::remove_file(&final_path).await;
    }
    tokio::fs::rename(&part_path, &final_path)
        .await
        .map_err(|e| AppError::Filesystem("保存驱动安装包失败".into(), e.to_string()))?;

    let _ = window.emit(
        "driver-download-progress",
        DriverDownloadProgress {
            downloaded,
            total: total.or(Some(downloaded)),
            percent: Some(100),
            stage: "launching".to_string(),
        },
    );

    let final_str = final_path.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        std::process::Command::new("cmd")
            .args(["/C", "start", "", &final_str])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| AppError::Misc(format!("拉起苹果官方安装向导失败: {e}")))?;
    }

    let _ = window.emit(
        "driver-download-progress",
        DriverDownloadProgress {
            downloaded,
            total: total.or(Some(downloaded)),
            percent: Some(100),
            stage: "done".to_string(),
        },
    );

    Ok(final_str)
}

#[tauri::command]
pub async fn open_microsoft_store_apple_devices() -> Result<(), AppError> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-windows-store://pdp/?productid=9NP83LWLPZ9K"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| AppError::Misc(format!("打开微软商店失败: {e}")))?;
    }

    Ok(())
}
