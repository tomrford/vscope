pub mod policy;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{Mutex, RwLock, broadcast, watch};
use tokio::task::JoinHandle;

use crate::model::{
    JsonObject, PersistentId, PollingSettings, RecoveryState, RetentionDays,
    SNAPSHOT_SAMPLE_FORMAT, SerialConfig, Settings, SettingsPatch, SnapshotDeviceRef,
    SnapshotDraft, SnapshotRecord, SnapshotSampleBlob, SnapshotSamplesWrite, SnapshotTrigger,
    Timestamp,
};
use crate::persistence::{Persistence, PersistenceError};
use crate::protocol::{
    ControlStatus, DeviceInfo, DeviceState, DeviceTiming, DeviceTrigger, SnapshotHeader,
    StaticMetadata,
};
use crate::serial::{
    DeviceError, DeviceManager, DeviceSummary, OpenDeviceOptions, RequestOptions, SerialEvent,
    SerialPortInfo, VScopeDevice,
};

use policy::{CommandDecision, can_capture_snapshot, decide_device_control};

const MAX_LOG_ENTRIES: usize = 100;
const MAX_ACTIVITY_ENTRIES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeStatus {
    Ready,
    Degraded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeActivityLevel {
    Warning,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeActivityEntry {
    pub id: String,
    pub level: RuntimeActivityLevel,
    pub message: String,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLogEntry {
    pub id: String,
    pub message: String,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeAppState {
    pub booted_at: Timestamp,
    pub updated_at: Timestamp,
    pub status: RuntimeStatus,
    pub settings: Settings,
    pub settings_recovery: RecoveryState,
    pub activity: Vec<RuntimeActivityEntry>,
    pub logs: Vec<RuntimeLogEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDeviceState {
    pub path: String,
    pub device_name: String,
    pub connected: bool,
    pub info: Option<DeviceInfo>,
    pub variables: Vec<String>,
    pub rt_labels: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceConfigState {
    pub timing: Option<DeviceTiming>,
    pub trigger: Option<DeviceTrigger>,
    pub channel_map: Vec<u8>,
    pub rt_values: BTreeMap<u8, f32>,
}

#[derive(Debug, Clone)]
pub enum DeviceControlCommand {
    Run,
    Stop,
    Trigger,
    SetTiming(DeviceTiming),
    SetTrigger(DeviceTrigger),
    SetRtValue { index: u8, value: f32 },
    SetChannelMap { channel: u8, variable: u8 },
}

impl DeviceControlCommand {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Run => "devices/run",
            Self::Stop => "devices/stop",
            Self::Trigger => "devices/trigger",
            Self::SetTiming(_) => "devices/setTiming",
            Self::SetTrigger(_) => "devices/setTrigger",
            Self::SetRtValue { .. } => "devices/setRtValue",
            Self::SetChannelMap { .. } => "devices/setChannelMap",
        }
    }
}

#[derive(Debug, Clone)]
pub enum CoreCommand {
    ClearActivity,
    PatchSettings(SettingsPatch),
    ConnectDevice {
        path: String,
        serial_config: Option<SerialConfig>,
    },
    DisconnectDevice,
    CaptureSnapshot {
        label: Option<String>,
    },
    DeleteSnapshot {
        id: PersistentId,
    },
    SetSnapshotFavorite {
        id: PersistentId,
        favorite: bool,
    },
    DeviceControl(DeviceControlCommand),
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CoreError {
    #[error("{operation}: {source}")]
    Persistence {
        operation: &'static str,
        #[source]
        source: PersistenceError,
    },
    #[error("{command}: {reason}")]
    Policy {
        command: &'static str,
        reason: String,
    },
    #[error("{operation}: {reason}")]
    Serial {
        operation: &'static str,
        reason: String,
    },
}

struct DeviceRuntimeState {
    status: ControlStatus,
    config: Option<DeviceConfigState>,
    frame: Option<Vec<f32>>,
}

struct ActiveMonitor {
    path: String,
    handle: JoinHandle<()>,
}

struct FrameSession {
    path: String,
    frames_tx: broadcast::Sender<Option<Vec<f32>>>,
    last_frame: RwLock<Option<Vec<f32>>>,
}

struct CoreInner {
    persistence: Persistence,
    serial: DeviceManager,
    app_tx: watch::Sender<Arc<RuntimeAppState>>,
    snapshots_tx: watch::Sender<Arc<Vec<SnapshotRecord>>>,
    active_device_tx: watch::Sender<Option<Arc<ActiveDeviceState>>>,
    device_status_tx: watch::Sender<Option<ControlStatus>>,
    device_config_tx: watch::Sender<Option<Arc<DeviceConfigState>>>,
    session: Mutex<Option<Arc<FrameSession>>>,
    monitor: Mutex<Option<ActiveMonitor>>,
    dispatch_lock: Mutex<()>,
    activity_seq: AtomicU64,
    event_watcher: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Clone)]
pub struct RuntimeCore {
    inner: Arc<CoreInner>,
}

impl RuntimeCore {
    pub async fn start(persistence: Persistence, serial: DeviceManager) -> Result<Self, CoreError> {
        let booted_at = Timestamp::now();
        let settings_state =
            persistence
                .read_settings()
                .await
                .map_err(|source| CoreError::Persistence {
                    operation: "settings/read",
                    source,
                })?;

        prune_expired_snapshots(
            &persistence,
            settings_state.settings.snapshots.retention_days,
        )
        .await?;

        let snapshots =
            persistence
                .list_snapshots(None)
                .await
                .map_err(|source| CoreError::Persistence {
                    operation: "snapshots/list",
                    source,
                })?;

        let app = finalize_app(RuntimeAppState {
            booted_at: booted_at.clone(),
            updated_at: booted_at,
            status: RuntimeStatus::Ready,
            settings: settings_state.settings,
            settings_recovery: settings_state.recovery,
            activity: Vec::new(),
            logs: Vec::new(),
        });

        let (app_tx, _) = watch::channel(Arc::new(app));
        let (snapshots_tx, _) = watch::channel(Arc::new(snapshots));
        let (active_device_tx, _) = watch::channel(None);
        let (device_status_tx, _) = watch::channel(None);
        let (device_config_tx, _) = watch::channel(None);

        let core = Self {
            inner: Arc::new(CoreInner {
                persistence,
                serial,
                app_tx,
                snapshots_tx,
                active_device_tx,
                device_status_tx,
                device_config_tx,
                session: Mutex::new(None),
                monitor: Mutex::new(None),
                dispatch_lock: Mutex::new(()),
                activity_seq: AtomicU64::new(0),
                event_watcher: Mutex::new(None),
            }),
        };

        let mut events_rx = core.inner.serial.subscribe_events();
        let watcher_core = core.clone();
        let handle = tokio::spawn(async move {
            loop {
                match events_rx.recv().await {
                    Ok(event) => {
                        let _guard = watcher_core.inner.dispatch_lock.lock().await;
                        watcher_core.handle_serial_event(event).await;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
        *core.inner.event_watcher.lock().await = Some(handle);

        Ok(core)
    }

    pub fn app(&self) -> Arc<RuntimeAppState> {
        Arc::clone(&self.inner.app_tx.borrow())
    }

    pub fn subscribe_app(&self) -> watch::Receiver<Arc<RuntimeAppState>> {
        self.inner.app_tx.subscribe()
    }

    pub fn snapshots(&self) -> Arc<Vec<SnapshotRecord>> {
        Arc::clone(&self.inner.snapshots_tx.borrow())
    }

    pub fn subscribe_snapshots(&self) -> watch::Receiver<Arc<Vec<SnapshotRecord>>> {
        self.inner.snapshots_tx.subscribe()
    }

    pub fn active_device(&self) -> Option<Arc<ActiveDeviceState>> {
        self.inner.active_device_tx.borrow().clone()
    }

    pub fn subscribe_active_device(&self) -> watch::Receiver<Option<Arc<ActiveDeviceState>>> {
        self.inner.active_device_tx.subscribe()
    }

    pub fn device_status(&self) -> Option<ControlStatus> {
        *self.inner.device_status_tx.borrow()
    }

    pub fn subscribe_device_status(&self) -> watch::Receiver<Option<ControlStatus>> {
        self.inner.device_status_tx.subscribe()
    }

    pub fn device_config(&self) -> Option<Arc<DeviceConfigState>> {
        self.inner.device_config_tx.borrow().clone()
    }

    pub fn subscribe_device_config(&self) -> watch::Receiver<Option<Arc<DeviceConfigState>>> {
        self.inner.device_config_tx.subscribe()
    }

    pub async fn last_frame(&self) -> Option<Vec<f32>> {
        let session = self.inner.session.lock().await.clone();
        match session {
            Some(session) => session.last_frame.read().await.clone(),
            None => None,
        }
    }

    pub async fn subscribe_frames(&self) -> Option<broadcast::Receiver<Option<Vec<f32>>>> {
        let session = self.inner.session.lock().await.clone();
        session.map(|s| s.frames_tx.subscribe())
    }

    pub async fn list_ports(&self) -> Result<Vec<SerialPortInfo>, CoreError> {
        match self.inner.serial.list_ports().await {
            Ok(ports) => Ok(ports),
            Err(err) => {
                let core_err = CoreError::Serial {
                    operation: "ports/list",
                    reason: err.to_string(),
                };
                self.error_app(core_err.to_string());
                Err(core_err)
            }
        }
    }

    pub async fn read_snapshot_samples(
        &self,
        id: PersistentId,
    ) -> Result<Option<SnapshotSampleBlob>, CoreError> {
        self.inner
            .persistence
            .read_snapshot_samples(id)
            .await
            .map_err(|source| CoreError::Persistence {
                operation: "snapshots/readSamples",
                source,
            })
    }

    pub async fn dispatch(&self, command: CoreCommand) -> Result<(), CoreError> {
        let _guard = self.inner.dispatch_lock.lock().await;
        let is_clear = matches!(command, CoreCommand::ClearActivity);
        let result = self.dispatch_unlocked(command).await;
        if let Err(ref err) = result
            && !is_clear
        {
            self.error_app(err.to_string());
        }
        result
    }

    pub async fn shutdown(&self) -> Result<(), CoreError> {
        if let Some(handle) = self.inner.event_watcher.lock().await.take() {
            handle.abort();
        }
        self.interrupt_monitor(None).await;
        *self.inner.session.lock().await = None;

        self.inner
            .serial
            .close_all()
            .await
            .map_err(|err| CoreError::Serial {
                operation: "shutdown",
                reason: err.to_string(),
            })?;

        if let Some(active) = self.active_device()
            && active.connected
        {
            let mut updated = (*active).clone();
            updated.connected = false;
            updated.error = None;
            self.inner
                .active_device_tx
                .send_replace(Some(Arc::new(updated)));
        }
        self.clear_live_device_stores();
        self.log_app("Runtime core shutdown closed the serial device");
        Ok(())
    }

    async fn dispatch_unlocked(&self, command: CoreCommand) -> Result<(), CoreError> {
        match command {
            CoreCommand::ClearActivity => {
                self.update_app(|app| app.activity.clear());
                Ok(())
            }
            CoreCommand::PatchSettings(patch) => {
                let state =
                    self.inner
                        .persistence
                        .patch_settings(patch)
                        .await
                        .map_err(|source| CoreError::Persistence {
                            operation: "settings/patch",
                            source,
                        })?;
                let retention = state.settings.snapshots.retention_days;
                self.update_app(|app| {
                    app.settings = state.settings;
                    app.settings_recovery = state.recovery;
                });
                self.refresh_snapshots(retention).await
            }
            CoreCommand::ConnectDevice {
                path,
                serial_config,
            } => self.connect_device(path, serial_config).await,
            CoreCommand::DisconnectDevice => self.disconnect_device().await,
            CoreCommand::CaptureSnapshot { label } => self.capture_snapshot(label).await,
            CoreCommand::DeleteSnapshot { id } => {
                self.inner
                    .persistence
                    .delete_snapshot(id)
                    .await
                    .map_err(|source| CoreError::Persistence {
                        operation: "snapshots/delete",
                        source,
                    })?;
                let retention = self.app().settings.snapshots.retention_days;
                self.refresh_snapshots(retention).await
            }
            CoreCommand::SetSnapshotFavorite { id, favorite } => {
                self.inner
                    .persistence
                    .set_snapshot_favorite(id, favorite)
                    .await
                    .map_err(|source| CoreError::Persistence {
                        operation: "snapshots/favorite",
                        source,
                    })?;
                let retention = self.app().settings.snapshots.retention_days;
                self.refresh_snapshots(retention).await
            }
            CoreCommand::DeviceControl(cmd) => self.control_device(cmd).await,
        }
    }

    async fn connect_device(
        &self,
        path: String,
        serial_config: Option<SerialConfig>,
    ) -> Result<(), CoreError> {
        let app = self.app();
        if let Some(active) = self.active_device()
            && active.connected
        {
            self.interrupt_monitor(None).await;
            self.close_session(&active.path).await;
            self.inner
                .serial
                .remove_device(&active.path)
                .await
                .map_err(|err| CoreError::Serial {
                    operation: "devices/disconnect",
                    reason: err.to_string(),
                })?;
            self.apply_disconnected_device(&active.path, &active.device_name);
        }

        self.interrupt_monitor(None).await;
        *self.inner.session.lock().await = None;

        let config = serial_config.unwrap_or_else(|| app.settings.default_serial_config.clone());
        let mut open_opts = OpenDeviceOptions::new(path.clone(), config);
        open_opts.request_timeout =
            Duration::from_millis(u64::from(app.settings.polling.serial_timeout_ms));
        open_opts.retry_attempts = app.settings.polling.retry_attempts;

        let device = self
            .inner
            .serial
            .open_device(open_opts)
            .await
            .map_err(|err| CoreError::Serial {
                operation: "devices/connect",
                reason: err.to_string(),
            })?;

        let summary = DeviceSummary::from_device(&device);
        let runtime_state = match read_device_runtime_state(&device, &summary.metadata).await {
            Ok(state) => state,
            Err(err) => {
                let _ = self.inner.serial.remove_device(device.path()).await;
                return Err(CoreError::Serial {
                    operation: "devices/connect",
                    reason: err.to_string(),
                });
            }
        };

        let settings_state = match self
            .inner
            .persistence
            .patch_settings(SettingsPatch {
                last_device_path: Some(Some(path.clone())),
                ..SettingsPatch::default()
            })
            .await
        {
            Ok(state) => state,
            Err(source) => {
                let _ = self.inner.serial.remove_device(device.path()).await;
                return Err(CoreError::Persistence {
                    operation: "settings/patch",
                    source,
                });
            }
        };

        self.update_app(|app| {
            app.settings = settings_state.settings;
            app.settings_recovery = settings_state.recovery;
        });

        let was_connected = self.active_device().is_some_and(|d| d.connected);
        let active = ActiveDeviceState {
            path: summary.path.clone(),
            device_name: summary.device_name.clone(),
            connected: true,
            info: Some(summary.metadata.info),
            variables: summary.metadata.variables,
            rt_labels: summary.metadata.rt_labels,
            error: None,
        };
        self.inner
            .active_device_tx
            .send_replace(Some(Arc::new(active)));
        self.inner
            .device_status_tx
            .send_replace(Some(runtime_state.status));
        self.inner
            .device_config_tx
            .send_replace(runtime_state.config.map(Arc::new));
        if !was_connected {
            self.log_app(format!(
                "Connected {} at {}",
                summary.device_name, summary.path
            ));
        }

        let (frames_tx, _) = broadcast::channel(32);
        let session = Arc::new(FrameSession {
            path: device.path().to_owned(),
            frames_tx,
            last_frame: RwLock::new(runtime_state.frame),
        });
        *self.inner.session.lock().await = Some(Arc::clone(&session));

        let monitor_core = self.clone();
        let monitor_device = device.clone();
        let polling = app.settings.polling.clone();
        let monitor_path = device.path().to_owned();
        let handle = tokio::spawn(async move {
            monitor_core
                .run_device_monitor(monitor_device, session, polling)
                .await;
        });
        *self.inner.monitor.lock().await = Some(ActiveMonitor {
            path: monitor_path,
            handle,
        });

        Ok(())
    }

    async fn disconnect_device(&self) -> Result<(), CoreError> {
        let Some(active) = self.active_device().filter(|d| d.connected) else {
            return Err(CoreError::Policy {
                command: "devices/disconnect",
                reason: "No connected device is available.".to_owned(),
            });
        };

        self.interrupt_monitor(None).await;
        self.close_session(&active.path).await;
        self.inner
            .serial
            .remove_device(&active.path)
            .await
            .map_err(|err| CoreError::Serial {
                operation: "devices/disconnect",
                reason: err.to_string(),
            })?;
        self.apply_disconnected_device(&active.path, &active.device_name);
        Ok(())
    }

    async fn control_device(&self, command: DeviceControlCommand) -> Result<(), CoreError> {
        let active = self.active_device();
        let status = self.device_status();
        let device_path = match decide_device_control(&command, active.as_deref(), status.as_ref())
        {
            CommandDecision::Allowed(device) => device.path.clone(),
            CommandDecision::Denied(reason) => {
                return Err(CoreError::Policy {
                    command: command.name(),
                    reason: reason.to_owned(),
                });
            }
        };

        let device = self
            .inner
            .serial
            .get_device(&device_path)
            .await
            .map_err(|err| CoreError::Serial {
                operation: command.name(),
                reason: err.to_string(),
            })?;

        let op_name = command.name();
        match command {
            DeviceControlCommand::Run => {
                let next = device.start().await.map_err(|err| {
                    let core_err = CoreError::Serial {
                        operation: op_name,
                        reason: err.to_string(),
                    };
                    self.apply_device_error(&device_path, &core_err);
                    core_err
                })?;
                self.publish_status(&device_path, next);
            }
            DeviceControlCommand::Stop => {
                let next = device.stop().await.map_err(|err| {
                    let core_err = CoreError::Serial {
                        operation: op_name,
                        reason: err.to_string(),
                    };
                    self.apply_device_error(&device_path, &core_err);
                    core_err
                })?;
                self.publish_status(&device_path, next);
            }
            DeviceControlCommand::Trigger => {
                let next = device.trigger().await.map_err(|err| {
                    let core_err = CoreError::Serial {
                        operation: op_name,
                        reason: err.to_string(),
                    };
                    self.apply_device_error(&device_path, &core_err);
                    core_err
                })?;
                self.publish_status(&device_path, next);
            }
            DeviceControlCommand::SetTiming(timing) => {
                let next = device.set_timing(timing).await.map_err(|err| {
                    let core_err = CoreError::Serial {
                        operation: op_name,
                        reason: err.to_string(),
                    };
                    self.apply_device_error(&device_path, &core_err);
                    core_err
                })?;
                self.apply_config_patch(&device_path, op_name, |cfg| cfg.timing = Some(next))?;
            }
            DeviceControlCommand::SetTrigger(trigger) => {
                let next = device.set_trigger(trigger).await.map_err(|err| {
                    let core_err = CoreError::Serial {
                        operation: op_name,
                        reason: err.to_string(),
                    };
                    self.apply_device_error(&device_path, &core_err);
                    core_err
                })?;
                self.apply_config_patch(&device_path, op_name, |cfg| cfg.trigger = Some(next))?;
            }
            DeviceControlCommand::SetRtValue { index, value } => {
                let next = device.set_rt_value(index, value).await.map_err(|err| {
                    let core_err = CoreError::Serial {
                        operation: op_name,
                        reason: err.to_string(),
                    };
                    self.apply_device_error(&device_path, &core_err);
                    core_err
                })?;
                self.apply_config_patch(&device_path, op_name, |cfg| {
                    cfg.rt_values.insert(index, next);
                })?;
            }
            DeviceControlCommand::SetChannelMap { channel, variable } => {
                let next = device
                    .set_channel_map(channel, variable)
                    .await
                    .map_err(|err| {
                        let core_err = CoreError::Serial {
                            operation: op_name,
                            reason: err.to_string(),
                        };
                        self.apply_device_error(&device_path, &core_err);
                        core_err
                    })?;
                self.apply_config_patch(&device_path, op_name, |cfg| cfg.channel_map = next)?;
            }
        }

        Ok(())
    }

    async fn capture_snapshot(&self, label: Option<String>) -> Result<(), CoreError> {
        let active = self.active_device();
        let status = self.device_status();
        let Some(active) = active.filter(|d| d.connected) else {
            return Err(CoreError::Policy {
                command: "snapshots/capture",
                reason: "No connected device is available.".to_owned(),
            });
        };

        if !can_capture_snapshot(Some(&active), status.as_ref()) {
            return Err(CoreError::Policy {
                command: "snapshots/capture",
                reason:
                    "Snapshot capture is available only when the connected device has a ready snapshot."
                        .to_owned(),
            });
        }

        let res = async {
            let device = self
                .inner
                .serial
                .get_device(&active.path)
                .await
                .map_err(|err| CoreError::Serial {
                    operation: "snapshots/capture",
                    reason: err.to_string(),
                })?;

            let captured_at = Timestamp::now();
            let header = device
                .get_snapshot_header()
                .await
                .map_err(|err| CoreError::Serial {
                    operation: "snapshots/capture",
                    reason: err.to_string(),
                })?;
            let bytes = device
                .collect_snapshot_bytes(Some(&header))
                .await
                .map_err(|err| CoreError::Serial {
                    operation: "snapshots/capture",
                    reason: err.to_string(),
                })?;

            let resolved_label = normalized_snapshot_label(
                label.as_deref(),
                &active.device_name,
                captured_at.as_str(),
            );
            let draft = snapshot_draft_from_capture(&active, &header, resolved_label, &captured_at);
            let record = self
                .inner
                .persistence
                .create_snapshot(
                    draft,
                    Some(SnapshotSamplesWrite {
                        format: SNAPSHOT_SAMPLE_FORMAT.to_owned(),
                        data: bytes,
                    }),
                )
                .await
                .map_err(|source| CoreError::Persistence {
                    operation: "snapshots/capture",
                    source,
                })?;

            let retention = self.app().settings.snapshots.retention_days;
            self.refresh_snapshots(retention).await?;
            self.clear_active_device_error(&active.path);
            self.log_app(format!(
                "Captured snapshot \"{}\" from {}",
                record.label, active.device_name
            ));
            Ok(())
        }
        .await;

        if let Err(ref err) = res {
            self.apply_device_error(&active.path, err);
        }
        res
    }

    async fn run_device_monitor(
        &self,
        device: VScopeDevice,
        session: Arc<FrameSession>,
        polling: PollingSettings,
    ) {
        let status_period = poll_duration(polling.state_hz);
        let frame_period = poll_duration(polling.frame_hz);

        let status_fut = async {
            loop {
                match device
                    .get_status(RequestOptions {
                        retry_attempts: Some(0),
                    })
                    .await
                {
                    Ok(status) => self.publish_status(device.path(), status),
                    Err(DeviceError::FrameParse(_)) => {}
                    Err(err) => {
                        return CoreError::Serial {
                            operation: "devices/status",
                            reason: err.to_string(),
                        };
                    }
                }
                tokio::time::sleep(status_period).await;
            }
        };

        let frame_fut = async {
            loop {
                match device
                    .get_frame(RequestOptions {
                        retry_attempts: Some(0),
                    })
                    .await
                {
                    Ok(frame) => {
                        *session.last_frame.write().await = Some(frame.clone());
                        let _ = session.frames_tx.send(Some(frame));
                    }
                    Err(DeviceError::FrameParse(_)) => {
                        let _ = session.frames_tx.send(None);
                    }
                    Err(err) => {
                        return CoreError::Serial {
                            operation: "devices/frame",
                            reason: err.to_string(),
                        };
                    }
                }
                tokio::time::sleep(frame_period).await;
            }
        };

        let fatal = tokio::select! {
            err = status_fut => err,
            err = frame_fut => err,
        };

        self.mark_device_lost(&device, fatal).await;
    }

    async fn mark_device_lost(&self, device: &VScopeDevice, error: CoreError) {
        let reason = error.to_string();
        let path = device.path();
        let name = device.device_name();

        self.update_active_device(path, |active| {
            active.connected = false;
            active.error = Some(reason.clone());
        });
        self.clear_live_device_stores();
        self.warn_app(format!("Lost {name} at {path}: {reason}"));
        self.close_session(path).await;
        let _ = self.inner.serial.remove_device(path).await;
    }

    async fn handle_serial_event(&self, event: SerialEvent) {
        match event {
            SerialEvent::DeviceOpened(_) => {}
            SerialEvent::DeviceRemoved(summary) => {
                if self.inner.serial.get_device(&summary.path).await.is_ok() {
                    return;
                }
                if self.active_device().is_some_and(|d| d.path == summary.path) {
                    self.interrupt_monitor(Some(&summary.path)).await;
                    self.close_session(&summary.path).await;
                    self.apply_disconnected_device(&summary.path, &summary.device_name);
                }
            }
            SerialEvent::DeviceLost { device, cause } => {
                if self.inner.serial.get_device(&device.path).await.is_ok() {
                    return;
                }
                if self.active_device().is_some_and(|d| d.path == device.path) {
                    self.interrupt_monitor(Some(&device.path)).await;
                    self.close_session(&device.path).await;
                    let reason = cause.to_string();
                    self.update_active_device(&device.path, |active| {
                        active.connected = false;
                        active.error = Some(reason.clone());
                    });
                    self.clear_live_device_stores();
                    self.warn_app(format!(
                        "Lost {} at {}: {reason}",
                        device.device_name, device.path
                    ));
                }
            }
        }
    }

    async fn refresh_snapshots(&self, retention: RetentionDays) -> Result<(), CoreError> {
        prune_expired_snapshots(&self.inner.persistence, retention).await?;
        let snapshots = self
            .inner
            .persistence
            .list_snapshots(None)
            .await
            .map_err(|source| CoreError::Persistence {
                operation: "snapshots/list",
                source,
            })?;
        self.inner.snapshots_tx.send_replace(Arc::new(snapshots));
        Ok(())
    }

    async fn interrupt_monitor(&self, path: Option<&str>) {
        let mut guard = self.inner.monitor.lock().await;
        let should_take = match guard.as_ref() {
            Some(mon) => path.is_none_or(|p| mon.path == p),
            None => false,
        };
        if should_take && let Some(mon) = guard.take() {
            mon.handle.abort();
        }
    }

    async fn close_session(&self, path: &str) {
        let mut guard = self.inner.session.lock().await;
        if guard.as_ref().is_some_and(|s| s.path == path) {
            guard.take();
        }
    }

    fn publish_status(&self, path: &str, status: ControlStatus) {
        if !self.active_device().is_some_and(|d| d.path == path) {
            return;
        }
        if self.device_status() != Some(status) {
            self.inner.device_status_tx.send_replace(Some(status));
        }
        self.clear_active_device_error(path);
    }

    fn apply_config_patch(
        &self,
        path: &str,
        command: &'static str,
        mutate: impl FnOnce(&mut DeviceConfigState),
    ) -> Result<(), CoreError> {
        let active_matches = self.active_device().is_some_and(|d| d.path == path);
        let Some(current) = self.device_config() else {
            return Err(CoreError::Policy {
                command,
                reason: "No editable device configuration is available.".to_owned(),
            });
        };
        if !active_matches {
            return Err(CoreError::Policy {
                command,
                reason: "No editable device configuration is available.".to_owned(),
            });
        }

        let mut next = (*current).clone();
        mutate(&mut next);
        self.inner
            .device_config_tx
            .send_replace(Some(Arc::new(next)));
        self.clear_active_device_error(path);
        Ok(())
    }

    fn apply_disconnected_device(&self, path: &str, device_name: &str) {
        let Some(active) = self.active_device() else {
            return;
        };
        if active.path != path || !active.connected {
            return;
        }
        let mut updated = (*active).clone();
        updated.connected = false;
        updated.error = None;
        self.inner
            .active_device_tx
            .send_replace(Some(Arc::new(updated)));
        self.clear_live_device_stores();
        self.log_app(format!("Disconnected {device_name} at {path}"));
    }

    fn clear_live_device_stores(&self) {
        self.inner.device_status_tx.send_replace(None);
        self.inner.device_config_tx.send_replace(None);
    }

    fn update_active_device(&self, path: &str, mutate: impl FnOnce(&mut ActiveDeviceState)) {
        if let Some(active) = self.active_device()
            && active.path == path
        {
            let mut updated = (*active).clone();
            mutate(&mut updated);
            if updated != *active {
                self.inner
                    .active_device_tx
                    .send_replace(Some(Arc::new(updated)));
            }
        }
    }

    fn clear_active_device_error(&self, path: &str) {
        self.update_active_device(path, |d| d.error = None);
    }

    fn apply_device_error(&self, path: &str, error: &CoreError) {
        let reason = error.to_string();
        self.update_active_device(path, |d| d.error = Some(reason));
    }

    fn update_app(&self, mutate: impl FnOnce(&mut RuntimeAppState)) {
        let current = self.app();
        let mut next = (*current).clone();
        mutate(&mut next);
        let finalized = finalize_app(next);
        self.inner.app_tx.send_replace(Arc::new(finalized));
    }

    fn log_app(&self, message: impl Into<String>) {
        let message = message.into();
        self.update_app(|app| {
            let now = Timestamp::now();
            append_log(&mut app.logs, message, now);
        });
    }

    fn warn_app(&self, message: impl Into<String>) {
        self.record_activity(RuntimeActivityLevel::Warning, message.into());
    }

    fn error_app(&self, message: impl Into<String>) {
        self.record_activity(RuntimeActivityLevel::Error, message.into());
    }

    fn record_activity(&self, level: RuntimeActivityLevel, message: String) {
        let seq = self.inner.activity_seq.fetch_add(1, Ordering::Relaxed) + 1;
        self.update_app(|app| {
            let now = Timestamp::now();
            append_activity(&mut app.activity, level, message.clone(), now.clone(), seq);
            append_log(&mut app.logs, message, now);
        });
    }
}

async fn prune_expired_snapshots(
    persistence: &Persistence,
    retention: RetentionDays,
) -> Result<(), CoreError> {
    let RetentionDays::Days(days) = retention else {
        return Ok(());
    };
    let now_millis = Timestamp::now().to_unix_millis();
    let cutoff_millis = now_millis - i64::from(days) * 86_400_000;
    let cutoff = Timestamp::from_unix_millis(cutoff_millis).unwrap_or_else(|_| Timestamp::now());
    persistence
        .prune_snapshots_before(cutoff)
        .await
        .map(|_| ())
        .map_err(|source| CoreError::Persistence {
            operation: "snapshots/prune",
            source,
        })
}

async fn read_device_runtime_state(
    device: &VScopeDevice,
    metadata: &StaticMetadata,
) -> Result<DeviceRuntimeState, DeviceError> {
    let status = device.get_status(RequestOptions::default()).await?;
    if status.state == DeviceState::Misconfigured {
        return Ok(DeviceRuntimeState {
            status,
            config: None,
            frame: None,
        });
    }

    let timing = device.get_timing().await?;
    let trigger = device.get_trigger().await?;
    let channel_map = device.get_channel_map().await?;
    let frame = device.get_frame(RequestOptions::default()).await?;
    let mut rt_values = BTreeMap::new();
    for index in 0..metadata.rt_labels.len() {
        let idx = index as u8;
        let value = device.get_rt_value(idx).await?;
        rt_values.insert(idx, value);
    }

    Ok(DeviceRuntimeState {
        status,
        config: Some(DeviceConfigState {
            timing: Some(timing),
            trigger: Some(trigger),
            channel_map,
            rt_values,
        }),
        frame: Some(frame),
    })
}

fn finalize_app(mut app: RuntimeAppState) -> RuntimeAppState {
    app.updated_at = Timestamp::now();
    app.status = if app.activity.is_empty() {
        RuntimeStatus::Ready
    } else {
        RuntimeStatus::Degraded
    };
    app
}

fn poll_duration(hz: f64) -> Duration {
    let ms = (1_000.0 / hz).round().max(10.0) as u64;
    Duration::from_millis(ms)
}

fn normalized_snapshot_label(label: Option<&str>, device_name: &str, captured_at: &str) -> String {
    match label.map(str::trim).filter(|s| !s.is_empty()) {
        Some(trimmed) => trimmed.to_owned(),
        None => format!("{device_name} {captured_at}"),
    }
}

fn snapshot_draft_from_capture(
    device: &ActiveDeviceState,
    header: &SnapshotHeader,
    label: String,
    captured_at: &Timestamp,
) -> SnapshotDraft {
    let mut metadata = JsonObject::new();
    metadata.insert(
        "capturedAt".to_owned(),
        serde_json::Value::String(captured_at.as_str().to_owned()),
    );
    metadata.insert(
        "deviceInfo".to_owned(),
        serde_json::to_value(&device.info).unwrap_or(serde_json::Value::Null),
    );
    metadata.insert(
        "variables".to_owned(),
        serde_json::to_value(&device.variables).unwrap_or(serde_json::Value::Null),
    );
    metadata.insert(
        "rtLabels".to_owned(),
        serde_json::to_value(&device.rt_labels).unwrap_or(serde_json::Value::Null),
    );

    SnapshotDraft {
        id: None,
        label,
        device: SnapshotDeviceRef {
            name: device.device_name.clone(),
        },
        channel_count: u32::from(header.channel_count),
        sample_count: u32::from(header.sample_count),
        sample_rate_hz: Some(header.sample_rate_hz),
        total_duration_seconds: header.total_duration_seconds,
        pre_trigger_seconds: header.pre_trigger_seconds,
        channel_map: header.channel_map.iter().map(|&c| u32::from(c)).collect(),
        trigger: SnapshotTrigger {
            threshold: f64::from(header.trigger.threshold),
            channel: u32::from(header.trigger.channel),
            mode: header.trigger.mode,
        },
        rt_values: header.rt_values.iter().map(|&v| f64::from(v)).collect(),
        metadata,
        created_at: None,
    }
}

fn append_activity(
    activity: &mut Vec<RuntimeActivityEntry>,
    level: RuntimeActivityLevel,
    message: String,
    now: Timestamp,
    seq: u64,
) {
    activity.insert(
        0,
        RuntimeActivityEntry {
            id: format!("{}:activity:{seq}", now.as_str()),
            level,
            message,
            created_at: now,
        },
    );
    activity.truncate(MAX_ACTIVITY_ENTRIES);
}

fn append_log(logs: &mut Vec<RuntimeLogEntry>, message: String, now: Timestamp) {
    let idx = logs.len();
    logs.insert(
        0,
        RuntimeLogEntry {
            id: format!("{}:log:{idx}", now.as_str()),
            message,
            created_at: now,
        },
    );
    logs.truncate(MAX_LOG_ENTRIES);
}
