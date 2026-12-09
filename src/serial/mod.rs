pub mod client;
pub mod device;
pub mod transport;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use thiserror::Error;
use tokio::sync::{Mutex, broadcast};

use crate::protocol::StaticMetadata;

pub use client::{ClientConfig, DeviceError, RequestOptions, SessionClosed, VScopeClient};
pub use device::{OpenDeviceOptions, VScopeDevice};
pub use transport::{
    ReadOutcome, SerialDriver, SerialError, SerialOpenOptions, SerialOperation, SerialPortInfo,
    SerialPortIo, SystemSerialDriver,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceSummary {
    pub path: String,
    pub device_name: String,
    pub metadata: StaticMetadata,
}

impl DeviceSummary {
    pub fn from_device(device: &VScopeDevice) -> Self {
        Self {
            path: device.path().to_owned(),
            device_name: device.device_name().to_owned(),
            metadata: device.metadata(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SerialEvent {
    DeviceOpened(DeviceSummary),
    DeviceRemoved(DeviceSummary),
    DeviceLost {
        device: DeviceSummary,
        cause: DeviceError,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ManagerError {
    #[error("device {path} is already open")]
    AlreadyOpen { path: String },
    #[error("device {identifier} not found")]
    NotFound { identifier: String },
    #[error(transparent)]
    Serial(#[from] SerialError),
    #[error(transparent)]
    Device(#[from] DeviceError),
}

struct ManagedEntry {
    token: u64,
    device: VScopeDevice,
}

/// Manages zero or more open `VScopeDevice` sessions in parallel (one OS thread per device).
#[derive(Clone)]
pub struct DeviceManager {
    driver: Arc<dyn SerialDriver>,
    entries: Arc<Mutex<HashMap<String, ManagedEntry>>>,
    next_token: Arc<AtomicU64>,
    events_tx: broadcast::Sender<SerialEvent>,
}

impl DeviceManager {
    pub fn new(driver: Arc<dyn SerialDriver>) -> Self {
        let (events_tx, _) = broadcast::channel(256);
        Self {
            driver,
            entries: Arc::new(Mutex::new(HashMap::new())),
            next_token: Arc::new(AtomicU64::new(1)),
            events_tx,
        }
    }

    pub fn system() -> Self {
        Self::new(Arc::new(SystemSerialDriver))
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<SerialEvent> {
        self.events_tx.subscribe()
    }

    pub async fn list_ports(&self) -> Result<Vec<SerialPortInfo>, SerialError> {
        let driver = Arc::clone(&self.driver);
        tokio::task::spawn_blocking(move || driver.list_ports())
            .await
            .map_err(|err| SerialError::List {
                message: format!("port list task failed: {err}"),
            })?
    }

    pub async fn open_device(
        &self,
        options: OpenDeviceOptions,
    ) -> Result<VScopeDevice, ManagerError> {
        let mut guard = self.entries.lock().await;
        if guard.contains_key(&options.path) {
            return Err(ManagerError::AlreadyOpen { path: options.path });
        }

        let device = VScopeDevice::open(Arc::clone(&self.driver), options).await?;
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        let path = device.path().to_owned();
        let summary = DeviceSummary::from_device(&device);

        guard.insert(
            path.clone(),
            ManagedEntry {
                token,
                device: device.clone(),
            },
        );
        drop(guard);

        let _ = self.events_tx.send(SerialEvent::DeviceOpened(summary));

        // Watch for unexpected device loss in the background.
        let entries = Arc::clone(&self.entries);
        let events_tx = self.events_tx.clone();
        let watched_device = device.clone();
        tokio::spawn(async move {
            if let Err(cause) = watched_device.wait_closed().await {
                let mut guard = entries.lock().await;
                let removed = match guard.get(&path) {
                    Some(entry) if entry.token == token => guard.remove(&path),
                    _ => None,
                };
                drop(guard);

                if let Some(entry) = removed {
                    let summary = DeviceSummary::from_device(&entry.device);
                    let _ = entry.device.close().await;
                    let _ = events_tx.send(SerialEvent::DeviceLost {
                        device: summary,
                        cause,
                    });
                }
            }
        });

        Ok(device)
    }

    pub async fn get_device(&self, path: &str) -> Result<VScopeDevice, ManagerError> {
        let guard = self.entries.lock().await;
        guard
            .get(path)
            .map(|entry| entry.device.clone())
            .ok_or_else(|| ManagerError::NotFound {
                identifier: path.to_owned(),
            })
    }

    pub async fn remove_device(&self, path: &str) -> Result<(), ManagerError> {
        let entry = {
            let mut guard = self.entries.lock().await;
            guard.remove(path).ok_or_else(|| ManagerError::NotFound {
                identifier: path.to_owned(),
            })?
        };

        let summary = DeviceSummary::from_device(&entry.device);
        entry.device.close().await?;
        let _ = self.events_tx.send(SerialEvent::DeviceRemoved(summary));
        Ok(())
    }

    pub async fn close_all(&self) -> Result<(), SerialError> {
        let removed: Vec<ManagedEntry> = {
            let mut guard = self.entries.lock().await;
            guard.drain().map(|(_, entry)| entry).collect()
        };

        let mut first_err: Option<SerialError> = None;
        for entry in removed {
            let summary = DeviceSummary::from_device(&entry.device);
            if let Err(err) = entry.device.close().await
                && first_err.is_none()
            {
                first_err = Some(err);
            }
            let _ = self.events_tx.send(SerialEvent::DeviceRemoved(summary));
        }

        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    pub async fn list_devices(&self) -> Vec<DeviceSummary> {
        let guard = self.entries.lock().await;
        guard
            .values()
            .map(|entry| DeviceSummary::from_device(&entry.device))
            .collect()
    }
}
