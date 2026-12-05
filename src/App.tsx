import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { load } from "@tauri-apps/plugin-store";

type DeviceInfo = {
  name: string;
  id: number;
  udid: string;
  connectionType: "USB" | "Network" | "Unknown";
  version: string;
};

type AppErrorPayload = {
  type?: string;
  message?: string;
};

type CertificateInfo = {
  name: string | null;
  certificateId: string | null;
  serialNumber: string | null;
  machineName: string | null;
  machineId: string | null;
};

type OperationUpdate = {
  updateType: "started" | "finished" | "failed";
  stepId: "download" | "install" | "pairing" | string;
  extraDetails?: AppErrorPayload | null;
};

type StepStatus = "pending" | "active" | "done" | "error";

type WindowsDriverStatus = {
  isWindows: boolean;
  ready: boolean;
  usbmuxdReachable: boolean;
  serviceInstalled: boolean;
  serviceRunning: boolean;
  message: string;
};

type DriverDownloadProgress = {
  downloaded: number;
  total: number | null;
  percent: number | null;
  stage: "downloading" | "launching" | "done" | string;
};

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ANISETTE_SERVERS = [
  { value: "new.ani.sidestore.io", label: "SideStore 官方新节点（推荐）" },
  { value: "ani.iloader.app", label: "iLoader 公共节点" },
  { value: "mac-ani.jkcoxson.com", label: "Jkcoxson 节点" },
  { value: "custom", label: "自定义服务器地址…" },
];

const storePromise = load("data.json");

function isWindowsPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return (navigator.userAgent || "").includes("Win");
}

function formatChineseError(raw: unknown): string {
  const errObj = (typeof raw === "object" && raw !== null ? raw : {}) as AppErrorPayload;
  const type = errObj.type ?? "";
  const message = errObj.message ?? String(raw ?? "未知错误");

  if (type === "usbmuxd") {
    return isWindowsPlatform()
      ? "未能连接 Apple 移动设备服务。请先在电脑安装苹果官方「Apple 设备」或非微软商店版 iTunes 驱动，然后点击刷新。"
      : "未能读取 USB 设备服务，请重新插拔数据线后重试。";
  }
  if (type === "remote_pairing" || type === "lockdown_pairing") {
    return `设备配对未完成：请解锁 iPhone，若屏幕弹出「信任此电脑」请点击信任并输入锁屏密码后重试。（详情：${message}）`;
  }
  if (type === "max_apps") {
    return "此免费 Apple ID 在当前设备上同时激活的自签应用已达上限（最多 3 个）。请先删除手机上的旧自签应用或使用付费开发者账号。";
  }
  if (type === "not_enough_app_ids") {
    return "7 天内新注册的免费 App ID 数量已达上限（最多 10 个），请稍后再试或使用已注册过同 Bundle ID 的账号。";
  }
  if (type === "account_locked") {
    return "Apple ID 出于安全原因被临时锁定，请前往 iforgot.apple.com 解锁后再试。";
  }
  if (type === "auth") {
    return `Apple ID 登录验证失败：请检查账号密码、双重认证验证码或切换签名节点。（详情：${message}）`;
  }
  if (type === "underage") {
    return "此 Apple ID 为未成年账户或尚未在苹果网站同意开发者协议，无法用于自签名。";
  }
  if (type === "anisette") {
    return `签名验证服务器响应失败，请切换上方签名服务器后重试。（详情：${message}）`;
  }
  if (type === "device_coms" || type === "device_coms_with_message") {
    return `与 iPhone 通信中断：请保持屏幕常亮并检查数据线连接后重试。（详情：${message}）`;
  }
  if (type === "house_arrest") {
    return `应用已安装，但写入配对文件失败：请先在手机打开一次应用，再重试安装。（详情：${message}）`;
  }
  return message;
}

export default function App() {
  const isWindows = useMemo(() => isWindowsPlatform(), []);

  // 设备状态
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<DeviceInfo | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [showPairingHintModal, setShowPairingHintModal] = useState(false);
  const [deviceRefreshing, setDeviceRefreshing] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  // 账户状态
  const [loggedInAs, setLoggedInAs] = useState<string | null>(null);
  const [storedIds, setStoredIds] = useState<string[]>([]);
  const [keyringOk, setKeyringOk] = useState<boolean>(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [saveCredentials, setSaveCredentials] = useState(true);
  const [anisettePreset, setAnisettePreset] = useState("new.ani.sidestore.io");
  const [customAnisette, setCustomAnisette] = useState("https://ani.sidestore.io");
  const [loggingIn, setLoggingIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // 弹窗状态
  const [tfaOpen, setTfaOpen] = useState(false);
  const [tfaCode, setTfaCode] = useState("");
  const [certsModal, setCertsModal] = useState<CertificateInfo[] | null>(null);
  const [selectedSerials, setSelectedSerials] = useState<string[]>([]);

  // Windows 前置驱动状态
  const [driverStatus, setDriverStatus] = useState<WindowsDriverStatus | null>(null);
  const [driverChecking, setDriverChecking] = useState(false);
  const [driverPromptDismissed, setDriverPromptDismissed] = useState(false);
  const [driverInstalling, setDriverInstalling] = useState(false);
  const [driverProgress, setDriverProgress] = useState<DriverDownloadProgress | null>(null);
  const [driverActionError, setDriverActionError] = useState<string | null>(null);
  const [driverLaunchedHint, setDriverLaunchedHint] = useState(false);

  // 一键安装状态
  const [installing, setInstalling] = useState(false);
  const [installDone, setInstallDone] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [stepStates, setStepStates] = useState<Record<"download" | "install" | "pairing", StepStatus>>({
    download: "pending",
    install: "pending",
    pairing: "pending",
  });

  const pairingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activePairingReqRef = useRef(0);
  const selectedDeviceRef = useRef<DeviceInfo | null>(null);
  selectedDeviceRef.current = selectedDevice;

  const effectiveAnisette = anisettePreset === "custom" ? customAnisette.trim() : anisettePreset;

  const clearPairingTimer = useCallback(() => {
    if (pairingTimerRef.current) {
      clearTimeout(pairingTimerRef.current);
      pairingTimerRef.current = null;
    }
  }, []);

  const refreshAccountState = useCallback(async () => {
    try {
      const current = await invoke<string | null>("logged_in_as");
      setLoggedInAs(current);
      const store = await storePromise;
      const ids = (await store.get<string[]>("ids")) ?? [];
      setStoredIds(ids);
      const savedServer = await store.get<string>("anisettePreset");
      if (savedServer && ANISETTE_SERVERS.some((s) => s.value === savedServer)) {
        setAnisettePreset(savedServer);
      }
      const kr = await invoke<boolean>("keyring_available");
      setKeyringOk(kr);
      if (!kr) setSaveCredentials(false);
    } catch {
      // 忽略首次读取异常
    }
  }, []);

  const selectAndPairDevice = useCallback(
    async (device: DeviceInfo | null) => {
      const reqId = ++activePairingReqRef.current;
      clearPairingTimer();
      setShowPairingHintModal(false);
      setDeviceError(null);

      if (!device) {
        setSelectedDevice(null);
        setPairingBusy(false);
        await invoke("set_selected_device", { device: null }).catch(() => {});
        return;
      }

      setPairingBusy(true);
      pairingTimerRef.current = setTimeout(() => {
        if (activePairingReqRef.current === reqId) {
          setShowPairingHintModal(true);
        }
      }, 250);

      try {
        await invoke("set_selected_device", { device });
        if (activePairingReqRef.current !== reqId) return;
        clearPairingTimer();
        setShowPairingHintModal(false);
        setPairingBusy(false);
        setSelectedDevice(device);
      } catch (err) {
        if (activePairingReqRef.current !== reqId) return;
        clearPairingTimer();
        setShowPairingHintModal(false);
        setPairingBusy(false);
        const msg = formatChineseError(err);
        if (!String((err as AppErrorPayload)?.message ?? err).toLowerCase().includes("cancel")) {
          setDeviceError(msg);
        }
        setSelectedDevice(null);
      }
    },
    [clearPairingTimer],
  );

  const loadDevices = useCallback(
    async (autoSelectIfNeeded = true) => {
      setDeviceRefreshing(true);
      setDeviceError(null);
      try {
        const results = await invoke<Array<{ Ok: DeviceInfo } | { Err: AppErrorPayload }>>("list_devices");
        const found: DeviceInfo[] = [];
        let firstErr: AppErrorPayload | null = null;

        for (const item of results) {
          if ("Ok" in item) {
            found.push(item.Ok);
          } else if ("Err" in item && !firstErr) {
            firstErr = item.Err;
          }
        }

        // 优先排列 USB 设备
        found.sort((a, b) => (a.connectionType === "USB" ? -1 : 1) - (b.connectionType === "USB" ? -1 : 1));
        setDevices(found);

        const current = selectedDeviceRef.current;
        if (current) {
          const stillHere = found.find((d) => d.udid === current.udid);
          if (!stillHere) {
            await selectAndPairDevice(null);
          }
        }

        if (autoSelectIfNeeded && !selectedDeviceRef.current && found.length > 0) {
          // 仅自动选第一台 USB 设备，或已有缓存配对文件的设备
          let target = found.find((d) => d.connectionType === "USB") ?? found[0];
          for (const d of found) {
            const hasPairing = await invoke<boolean>("has_stored_rppairing", { device: d }).catch(() => false);
            if (hasPairing) {
              target = d;
              break;
            }
          }
          await selectAndPairDevice(target);
        } else if (found.length === 0 && firstErr) {
          setDeviceError(formatChineseError(firstErr));
        }
      } catch (err) {
        setDevices([]);
        setDeviceError(formatChineseError(err));
      } finally {
        setDeviceRefreshing(false);
      }
    },
    [selectAndPairDevice],
  );

  const prevDriverReadyRef = useRef<boolean | null>(null);

  const checkDriver = useCallback(async (triggerDeviceScan = false) => {
    setDriverChecking(true);
    try {
      const status = await invoke<WindowsDriverStatus>("check_windows_driver");
      setDriverStatus(status);
      if (status.ready) {
        setDriverActionError(null);
        if (prevDriverReadyRef.current === false || triggerDeviceScan) {
          loadDevices(true);
        }
      }
      prevDriverReadyRef.current = status.ready;
    } catch {
      // 忽略瞬时检测异常
    } finally {
      setDriverChecking(false);
    }
  }, [loadDevices]);

  // 初始化 + 全局事件监听 + 设备与前置驱动轮询
  useEffect(() => {
    refreshAccountState();
    checkDriver(false);
    loadDevices(true);

    const onWindowFocus = () => {
      checkDriver(true);
    };
    window.addEventListener("focus", onWindowFocus);

    const poll = setInterval(() => {
      if (isWindows && !prevDriverReadyRef.current) {
        checkDriver(true);
      }
      // 仅当当前未连接且未正在配对/安装时自动检测新插上的手机
      if (!selectedDeviceRef.current && !pairingBusy && !installing) {
        loadDevices(true);
      }
    }, 3800);

    return () => {
      window.removeEventListener("focus", onWindowFocus);
      clearInterval(poll);
    };
  }, [checkDriver, isWindows, loadDevices, refreshAccountState, pairingBusy, installing]);

  useEffect(() => {
    let unlisten2fa: (() => void) | undefined;
    let unlistenCerts: (() => void) | undefined;
    let unlistenOp: (() => void) | undefined;
    let unlistenDriver: (() => void) | undefined;

    (async () => {
      unlistenDriver = await listen<DriverDownloadProgress>("driver-download-progress", (ev) => {
        setDriverProgress(ev.payload);
      });
      unlisten2fa = await listen("2fa-required", () => {
        setTfaCode("");
        setTfaOpen(true);
      });

      unlistenCerts = await listen<CertificateInfo[]>("max-certs-reached", (ev) => {
        const list = ev.payload ?? [];
        setSelectedSerials(
          list.map((c) => c.serialNumber).filter((s): s is string => Boolean(s)),
        );
        setCertsModal(list);
      });

      unlistenOp = await listen<OperationUpdate>("operation_install_sidestore", (ev) => {
        const { stepId, updateType, extraDetails } = ev.payload;
        if (stepId === "download" || stepId === "install" || stepId === "pairing") {
          setStepStates((prev) => ({
            ...prev,
            [stepId]:
              updateType === "started"
                ? "active"
                : updateType === "finished"
                  ? "done"
                  : "error",
          }));
        }
        if (updateType === "failed" && extraDetails) {
          setInstallError(formatChineseError(extraDetails));
        }
      });
    })();

    return () => {
      unlisten2fa?.();
      unlistenCerts?.();
      unlistenOp?.();
      unlistenDriver?.();
    };
  }, []);

  const performLoginWithForm = async (): Promise<boolean> => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setAuthError("请输入 Apple ID 邮箱和密码");
      return false;
    }
    if (!effectiveAnisette) {
      setAuthError("请选择或填写有效的签名服务器地址");
      return false;
    }

    setLoggingIn(true);
    setAuthError(null);
    try {
      const store = await storePromise;
      await store.set("anisettePreset", anisettePreset);
      await invoke("login_new", {
        email: trimmedEmail,
        password,
        anisetteServer: effectiveAnisette,
        saveCredentials: keyringOk && saveCredentials,
      });
      await refreshAccountState();
      setPassword("");
      return true;
    } catch (err) {
      setAuthError(formatChineseError(err));
      return false;
    } finally {
      setLoggingIn(false);
    }
  };

  const performLoginStored = async (savedEmail: string) => {
    setLoggingIn(true);
    setAuthError(null);
    try {
      await invoke("login_stored", {
        email: savedEmail,
        anisetteServer: effectiveAnisette,
      });
      await refreshAccountState();
    } catch (err) {
      setAuthError(formatChineseError(err));
    } finally {
      setLoggingIn(false);
    }
  };

  const handleSignOut = async () => {
    await invoke("invalidate_account").catch(() => {});
    setLoggedInAs(null);
    setInstallDone(false);
    setInstallError(null);
  };

  const handleDeleteStored = async (savedEmail: string) => {
    await invoke("delete_account", { email: savedEmail }).catch(() => {});
    await refreshAccountState();
  };

  const handleOneClickInstall = async () => {
    setInstallError(null);
    setInstallDone(false);

    if (!selectedDevice) {
      setDeviceError("请先用数据线连接 iPhone 并完成信任配对");
      return;
    }

    // 若尚未登录但填好了表单，则无缝先登录再继续安装
    if (!loggedInAs) {
      const ok = await performLoginWithForm();
      if (!ok) return;
    }

    setInstalling(true);
    setStepStates({
      download: "pending",
      install: "pending",
      pairing: "pending",
    });

    try {
      await invoke("install_sidestore_operation", {
        nightly: false,
        liveContainer: false,
      });
      setStepStates({
        download: "done",
        install: "done",
        pairing: "done",
      });
      setInstallDone(true);
    } catch (err) {
      setInstallError(formatChineseError(err));
    } finally {
      setInstalling(false);
    }
  };

  const handleStartAppleService = async () => {
    setDriverActionError(null);
    setDriverInstalling(true);
    try {
      await invoke("start_apple_mobile_device_service");
      await checkDriver(true);
    } catch (err) {
      setDriverActionError(formatChineseError(err));
    } finally {
      setDriverInstalling(false);
    }
  };

  const handleInstallWindowsDriver = async () => {
    setDriverActionError(null);
    setDriverLaunchedHint(false);
    setDriverInstalling(true);
    setDriverProgress({
      downloaded: 0,
      total: null,
      percent: 0,
      stage: "downloading",
    });
    try {
      await invoke<string>("install_windows_apple_driver");
      setDriverLaunchedHint(true);
      await checkDriver(true);
    } catch (err) {
      setDriverActionError(formatChineseError(err));
    } finally {
      setDriverInstalling(false);
    }
  };

  const handleOpenMicrosoftStore = async () => {
    setDriverActionError(null);
    try {
      await invoke("open_microsoft_store_apple_devices");
    } catch (err) {
      setDriverActionError(formatChineseError(err));
    }
  };

  const driverReady = !isWindows || Boolean(driverStatus?.ready);
  const showDriverGateModal =
    isWindows && driverStatus !== null && !driverStatus.ready && !driverPromptDismissed;

  const canOneClick =
    driverReady &&
    Boolean(selectedDevice) &&
    !pairingBusy &&
    !installing &&
    !loggingIn &&
    (Boolean(loggedInAs) || (email.trim().length > 0 && password.length > 0));

  return (
    <div className="shell">
      <header className="app-header">
        <div className="app-badge" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
            <path d="M16 16h5v5" />
          </svg>
        </div>
        <div>
          <h1 className="app-title">自动续签一键安装器</h1>
          <p className="app-subtitle">插上数据线即可全自动签名安装并写入本机免电脑配对凭证</p>
        </div>
      </header>

      {/* Windows 前置环境检测必检栏 */}
      {isWindows && driverStatus && !driverStatus.ready && (
        <section>
          <div className="section-header">
            <div className="section-title">
              <span className="status-dot orange" />
              <span>前置环境检测（Windows 必装）</span>
            </div>
            <button
              type="button"
              className="pill-btn"
              disabled={driverChecking || driverInstalling}
              onClick={() => checkDriver(true)}
            >
              {driverChecking ? "检测中…" : "重新检测"}
            </button>
          </div>
          <div className="card">
            <div className="row-stack">
              <div className="notice-box warn">{driverStatus.message}</div>

              {driverProgress && driverInstalling && (
                <div className="driver-progress-wrap">
                  <div className="driver-progress-track">
                    <div
                      className="driver-progress-fill"
                      style={{ width: `${driverProgress.percent ?? 15}%` }}
                    />
                  </div>
                  <div className="driver-progress-meta tabular-nums">
                    <span>
                      {driverProgress.stage === "launching"
                        ? "正在打开苹果官方安装向导…"
                        : "正在从苹果官方服务器下载驱动…"}
                    </span>
                    <span>
                      {driverProgress.total
                        ? `${formatMegabytes(driverProgress.downloaded)} / ${formatMegabytes(driverProgress.total)} (${driverProgress.percent ?? 0}%)`
                        : formatMegabytes(driverProgress.downloaded)}
                    </span>
                  </div>
                </div>
              )}

              {driverLaunchedHint && !driverStatus.ready && (
                <div className="notice-box info">
                  已拉起苹果官方安装向导，请点击「下一步」完成安装；安装结束后切回本窗口即会自动通过检测。
                </div>
              )}

              {driverActionError && <div className="notice-box error">{driverActionError}</div>}

              {driverStatus.serviceInstalled && !driverStatus.serviceRunning ? (
                <button
                  type="button"
                  className="primary-btn"
                  disabled={driverInstalling}
                  onClick={handleStartAppleService}
                >
                  {driverInstalling ? "正在请求权限启动…" : "一键启动苹果设备服务"}
                </button>
              ) : (
                <button
                  type="button"
                  className="primary-btn"
                  disabled={driverInstalling}
                  onClick={handleInstallWindowsDriver}
                >
                  {driverInstalling
                    ? "正在下载并拉起驱动安装…"
                    : "一键下载并安装苹果官方驱动（大陆直连）"}
                </button>
              )}

              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="secondary-btn"
                  disabled={driverInstalling}
                  onClick={handleOpenMicrosoftStore}
                >
                  微软商店装「Apple 设备」
                </button>
                {driverStatus.serviceInstalled && (
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={driverInstalling}
                    onClick={handleInstallWindowsDriver}
                  >
                    重装官网驱动
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 第一步：连接设备 */}
      <section>
        <div className="section-header">
          <div className="section-title">
            <span className={`step-num ${selectedDevice ? "done" : ""}`}>1</span>
            <span>连接 iPhone / iPad</span>
          </div>
          <button
            type="button"
            className="pill-btn"
            disabled={deviceRefreshing || installing}
            onClick={() => loadDevices(true)}
          >
            {deviceRefreshing ? "检测中…" : "刷新设备"}
          </button>
        </div>

        <div className="card">
          {selectedDevice ? (
            <div className="row">
              <div className="device-main">
                <span className="status-dot green" />
                <div>
                  <div className="device-name">{selectedDevice.name}</div>
                  <div className="device-meta tabular-nums">
                    iOS {selectedDevice.version} · {selectedDevice.connectionType === "USB" ? "USB 有线连接" : "网络发现"} · 配对凭证已就绪
                  </div>
                </div>
              </div>
              {devices.length > 1 && (
                <button
                  type="button"
                  className="pill-btn"
                  disabled={installing}
                  onClick={() => selectAndPairDevice(null)}
                >
                  更换设备
                </button>
              )}
            </div>
          ) : devices.length > 0 ? (
            devices.map((dev) => (
              <div key={dev.udid} className="row">
                <div className="device-main">
                  <span className={`status-dot ${pairingBusy ? "orange" : "orange"}`} />
                  <div>
                    <div className="device-name">{dev.name}</div>
                    <div className="device-meta tabular-nums">
                      iOS {dev.version} · {dev.connectionType === "USB" ? "USB 连接" : "网络设备"}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="pill-btn accent"
                  disabled={pairingBusy || installing}
                  onClick={() => selectAndPairDevice(dev)}
                >
                  {pairingBusy ? "配对中…" : "连接并配对"}
                </button>
              </div>
            ))
          ) : (
            <div className="row-stack">
              <div className="device-main">
                <span className="status-dot orange" />
                <div>
                  <div className="device-name">等待连接设备</div>
                  <div className="device-meta">
                    请用数据线把 iPhone 连到电脑，解锁屏幕并点击「信任此电脑」
                  </div>
                </div>
              </div>
              {isWindows && (
                <div className={`notice-box ${driverStatus?.ready ? "success" : "info"}`}>
                  {driverStatus?.ready
                    ? "苹果驱动环境已就绪（Apple 移动设备服务正常运行中），插上线即可自动识别。"
                    : "请先完成上方「前置环境检测」，装好苹果官方驱动后再连接手机。"}
                </div>
              )}
            </div>
          )}

          {deviceError && (
            <div className="row-stack">
              <div className="notice-box error">{deviceError}</div>
            </div>
          )}
        </div>
      </section>

      {/* 第二步：Apple ID 登录 */}
      <section>
        <div className="section-header">
          <div className="section-title">
            <span className={`step-num ${loggedInAs ? "done" : ""}`}>2</span>
            <span>登录 Apple ID（用于设备签名）</span>
          </div>
        </div>

        <div className="card">
          {loggedInAs ? (
            <div className="row">
              <div className="device-main">
                <span className="status-dot green" />
                <div>
                  <div className="device-name">{loggedInAs}</div>
                  <div className="device-meta">已登录开发者会话，可随时开始一键安装</div>
                </div>
              </div>
              <button
                type="button"
                className="pill-btn"
                disabled={installing}
                onClick={handleSignOut}
              >
                切换账号
              </button>
            </div>
          ) : (
            <div className="row-stack">
              {storedIds.length > 0 && (
                <div className="form-grid">
                  <span className="input-label">本机已保存账号</span>
                  {storedIds.map((savedId) => (
                    <div
                      key={savedId}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: 10,
                        background: "var(--bg-secondary)",
                      }}
                    >
                      <span style={{ fontSize: 13.5, fontWeight: 500 }}>{savedId}</span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          type="button"
                          className="pill-btn accent"
                          disabled={loggingIn || installing}
                          onClick={() => performLoginStored(savedId)}
                        >
                          {loggingIn ? "登录中…" : "一键登录"}
                        </button>
                        <button
                          type="button"
                          className="pill-btn danger"
                          disabled={loggingIn || installing}
                          onClick={() => handleDeleteStored(savedId)}
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="form-grid">
                <div className="input-group">
                  <label className="input-label" htmlFor="apple-email">
                    Apple ID 邮箱
                  </label>
                  <input
                    id="apple-email"
                    type="email"
                    className="apple-input"
                    placeholder="example@icloud.com"
                    value={email}
                    disabled={loggingIn || installing}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>

                <div className="input-group">
                  <label className="input-label" htmlFor="apple-pass">
                    密码
                  </label>
                  <input
                    id="apple-pass"
                    type="password"
                    className="apple-input"
                    placeholder="仅用于直连 Apple 官网签发开发证书"
                    value={password}
                    disabled={loggingIn || installing}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </div>

                <div className="input-group">
                  <label className="input-label" htmlFor="anisette-select">
                    签名验证节点（默认推荐节点不可用时再切换）
                  </label>
                  <select
                    id="anisette-select"
                    className="apple-select"
                    value={anisettePreset}
                    disabled={loggingIn || installing}
                    onChange={(e) => setAnisettePreset(e.target.value)}
                  >
                    {ANISETTE_SERVERS.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </div>

                {anisettePreset === "custom" && (
                  <div className="input-group">
                    <input
                      type="text"
                      className="apple-input"
                      placeholder="https://ani.yourserver.com"
                      value={customAnisette}
                      disabled={loggingIn || installing}
                      onChange={(e) => setCustomAnisette(e.target.value)}
                    />
                  </div>
                )}

                {keyringOk && (
                  <div className="switch-row">
                    <span>安全保存在系统钥匙串（下次免输密码）</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={saveCredentials}
                      className={`apple-switch ${saveCredentials ? "checked" : ""}`}
                      onClick={() => setSaveCredentials((v) => !v)}
                    >
                      <span className="apple-switch-thumb" />
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  className="secondary-btn"
                  disabled={loggingIn || installing || !email.trim() || !password}
                  onClick={performLoginWithForm}
                >
                  {loggingIn ? "正在验证 Apple ID…" : "仅登录验证账号"}
                </button>
              </div>
            </div>
          )}

          {authError && (
            <div className="row-stack">
              <div className="notice-box error">{authError}</div>
            </div>
          )}
        </div>
      </section>

      {/* 第三步：一键安装 */}
      <section>
        <div className="section-header">
          <div className="section-title">
            <span className={`step-num ${installDone ? "done" : ""}`}>3</span>
            <span>安装并自动配对</span>
          </div>
        </div>

        <div className="card">
          <div className="row-stack">
            <button
              type="button"
              className="primary-btn"
              disabled={!canOneClick}
              onClick={handleOneClickInstall}
            >
              {installing
                ? "正在全自动安装与配对…"
                : loggingIn
                  ? "正在登录 Apple ID…"
                  : "一键安装到 iPhone"}
            </button>

            {(installing || installDone || installError) && (
              <div className="steps-list">
                <ProgressItem status={stepStates.download} text="1. 读取内置通用安装包 (AutoRefresher.ipa)" />
                <ProgressItem status={stepStates.install} text="2. 自动向 Apple 申请签名并安装到 iPhone" />
                <ProgressItem status={stepStates.pairing} text="3. 自动生成并注入本机免电脑配对凭证" />
              </div>
            )}

            {installError && <div className="notice-box error">{installError}</div>}

            {installDone && (
              <div className="notice-box success">
                <strong>安装与自动配对已全部完成！</strong>
                <ol className="guide-list">
                  <li>
                    <strong>首次安装请在手机授权：</strong>打开「设置」→「通用」→「VPN与设备管理」信任你的账号证书；若提示未开启开发者模式，请在「设置」→「隐私与安全性」→「开发者模式」开启并重启一次。
                  </li>
                  <li>
                    <strong>以后免电脑续签：</strong>打开手机上的「StosVPN」或「LocalDevVPN」连上本地通道，再打开「自动续签」点「全部续签」即可（无需再导入任何配对文件）。
                  </li>
                </ol>
              </div>
            )}
          </div>
        </div>
      </section>

      <div className="footer-note">内置专用精简版 SideStore · 全程本地签名直连苹果官方服务器</div>

      {/* Windows 首屏强制前置驱动检测拦截弹窗 */}
      {showDriverGateModal && driverStatus && (
        <div className="modal-backdrop">
          <div className="modal-sheet" role="dialog" aria-modal="true">
            <h2 className="modal-title">前置环境检测：需要安装苹果驱动</h2>
            <p className="modal-desc">{driverStatus.message}</p>

            {driverProgress && driverInstalling && (
              <div className="driver-progress-wrap">
                <div className="driver-progress-track">
                  <div
                    className="driver-progress-fill"
                    style={{ width: `${driverProgress.percent ?? 15}%` }}
                  />
                </div>
                <div className="driver-progress-meta tabular-nums">
                  <span>
                    {driverProgress.stage === "launching"
                      ? "正在打开安装向导…"
                      : "正在下载（苹果官方直链）…"}
                  </span>
                  <span>
                    {driverProgress.total
                      ? `${formatMegabytes(driverProgress.downloaded)} / ${formatMegabytes(driverProgress.total)} (${driverProgress.percent ?? 0}%)`
                      : formatMegabytes(driverProgress.downloaded)}
                  </span>
                </div>
              </div>
            )}

            {driverLaunchedHint && (
              <div className="notice-box info">
                已弹出苹果安装程序！完成向导后点下方「已安装，重新检测」即可自动进入下一步。
              </div>
            )}

            {driverActionError && <div className="notice-box error">{driverActionError}</div>}

            <div className="modal-actions-col">
              {driverStatus.serviceInstalled && !driverStatus.serviceRunning ? (
                <button
                  type="button"
                  className="primary-btn"
                  disabled={driverInstalling}
                  onClick={handleStartAppleService}
                >
                  {driverInstalling ? "正在启动服务…" : "一键启动苹果设备服务"}
                </button>
              ) : (
                <button
                  type="button"
                  className="primary-btn"
                  disabled={driverInstalling}
                  onClick={handleInstallWindowsDriver}
                >
                  {driverInstalling
                    ? "正在下载驱动安装包…"
                    : "一键下载并安装苹果官方驱动（大陆直连）"}
                </button>
              )}

              <button
                type="button"
                className="secondary-btn"
                disabled={driverInstalling}
                onClick={handleOpenMicrosoftStore}
              >
                打开微软商店安装「Apple 设备」（更轻量）
              </button>

              <div className="modal-actions" style={{ justifyContent: "space-between", marginTop: 2 }}>
                <button
                  type="button"
                  className="pill-btn"
                  disabled={driverInstalling}
                  onClick={() => setDriverPromptDismissed(true)}
                >
                  稍后提醒
                </button>
                <button
                  type="button"
                  className="pill-btn accent"
                  disabled={driverChecking || driverInstalling}
                  onClick={() => checkDriver(true)}
                >
                  {driverChecking ? "检测中…" : "已安装，重新检测"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 等待 iPhone 信任/配对提示 */}
      {showPairingHintModal && (
        <div className="modal-backdrop">
          <div className="modal-sheet" role="dialog" aria-modal="true">
            <h2 className="modal-title">请在 iPhone 上确认信任</h2>
            <p className="modal-desc">
              正在为你的 iPhone 自动生成本机免电脑配对凭证。请保持手机亮屏，若屏幕上弹出「信任此电脑」或要求输入锁屏密码，请点击确认。
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="pill-btn danger"
                onClick={async () => {
                  await invoke("cancel_pairing").catch(() => {});
                  clearPairingTimer();
                  setShowPairingHintModal(false);
                  setPairingBusy(false);
                }}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 双重认证弹窗 */}
      {tfaOpen && (
        <div className="modal-backdrop">
          <div className="modal-sheet" role="dialog" aria-modal="true">
            <h2 className="modal-title">输入双重认证验证码</h2>
            <p className="modal-desc">
              Apple 已向你的受信任设备发送了 6 位数字验证码，请在下方输入以继续。
            </p>
            <form
              className="form-grid"
              onSubmit={async (e) => {
                e.preventDefault();
                const clean = tfaCode.replace(/\D/g, "");
                if (clean.length !== 6) return;
                await emit("2fa-recieved", clean);
                setTfaOpen(false);
                setTfaCode("");
              }}
            >
              <input
                autoFocus
                type="text"
                inputMode="numeric"
                maxLength={6}
                className="apple-input tabular-nums"
                style={{ textAlign: "center", fontSize: 18, letterSpacing: "0.25em" }}
                placeholder="6 位数字"
                value={tfaCode}
                onChange={(e) => setTfaCode(e.target.value)}
              />
              <div className="modal-actions">
                <button
                  type="button"
                  className="pill-btn"
                  onClick={async () => {
                    await emit("2fa-recieved", "");
                    setTfaOpen(false);
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="pill-btn accent"
                  disabled={tfaCode.replace(/\D/g, "").length !== 6}
                >
                  验证并继续
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 证书数量达到上限弹窗 */}
      {certsModal !== null && (
        <div className="modal-backdrop">
          <div className="modal-sheet" role="dialog" aria-modal="true">
            <h2 className="modal-title">需要清理旧开发证书</h2>
            <p className="modal-desc">
              你的 Apple ID 当前开发证书数量已达苹果上限。请选择要注销的旧证书以继续签名（不会删除手机里已有的数据）：
            </p>
            <div className="cert-list">
              {certsModal.map((cert) => {
                const sn = cert.serialNumber ?? "";
                const checked = selectedSerials.includes(sn);
                return (
                  <label key={sn || cert.certificateId} className="cert-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        if (!sn) return;
                        setSelectedSerials((prev) =>
                          prev.includes(sn) ? prev.filter((x) => x !== sn) : [...prev, sn],
                        );
                      }}
                    />
                    <span>
                      {cert.machineName || cert.name || "开发证书"}
                      {sn ? ` (${sn.slice(0, 8)})` : ""}
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="pill-btn"
                onClick={async () => {
                  await emit("max-certs-response", null);
                  setCertsModal(null);
                }}
              >
                取消安装
              </button>
              <button
                type="button"
                className="pill-btn accent"
                disabled={selectedSerials.length === 0}
                onClick={async () => {
                  await emit("max-certs-response", selectedSerials);
                  setCertsModal(null);
                }}
              >
                注销并继续
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ProgressItem({ status, text }: { status: StepStatus; text: string }) {
  return (
    <div className="progress-row">
      <div className="progress-icon">
        {status === "active" && <div className="spinner" />}
        {status === "done" && (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--green)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        )}
        {status === "error" && (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--red)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        )}
        {status === "pending" && (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2">
            <circle cx="12" cy="12" r="8" />
          </svg>
        )}
      </div>
      <span
        style={{
          color:
            status === "error"
              ? "var(--red)"
              : status === "done" || status === "active"
                ? "var(--text-primary)"
                : "var(--text-secondary)",
          fontWeight: status === "active" ? 600 : 400,
        }}
      >
        {text}
      </span>
    </div>
  );
}
