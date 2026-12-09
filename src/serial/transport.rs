use std::io::{self, Read, Write};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serialport::{DataBits, Parity, SerialPortType, StopBits};
use thiserror::Error;

use crate::model::{SerialConfig, SerialDataBits, SerialParity, SerialStopBits};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialPortInfo {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manufacturer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serial_number: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pnp_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SerialOpenOptions {
    pub path: String,
    pub config: SerialConfig,
}

impl SerialOpenOptions {
    pub fn new(path: impl Into<String>, config: SerialConfig) -> Self {
        Self {
            path: path.into(),
            config,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SerialOperation {
    List,
    Open,
    Read,
    Write,
    Drain,
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SerialError {
    #[error("failed to list serial ports: {message}")]
    List { message: String },
    #[error("failed to open serial port {path}: {message}")]
    Open { path: String, message: String },
    #[error("unsupported serial configuration for {path}: {message}")]
    UnsupportedConfig { path: String, message: String },
    #[error("serial {operation:?} failed on {path}: {message}")]
    Io {
        path: String,
        operation: SerialOperation,
        message: String,
    },
    #[error("serial connection closed during {operation:?} on {path}")]
    ConnectionClosed {
        path: String,
        operation: SerialOperation,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadOutcome {
    Bytes(usize),
    Timeout,
}

pub trait SerialPortIo: Send {
    fn read_chunk(&mut self, buf: &mut [u8], timeout: Duration)
    -> Result<ReadOutcome, SerialError>;
    fn write_all_and_flush(&mut self, bytes: &[u8]) -> Result<(), SerialError>;
    fn poll_alive(&mut self) -> Result<(), SerialError>;
    fn close(&mut self) -> Result<(), SerialError>;
}

pub trait SerialDriver: Send + Sync {
    fn list_ports(&self) -> Result<Vec<SerialPortInfo>, SerialError>;
    fn open(&self, options: &SerialOpenOptions) -> Result<Box<dyn SerialPortIo>, SerialError>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemSerialDriver;

impl SerialDriver for SystemSerialDriver {
    fn list_ports(&self) -> Result<Vec<SerialPortInfo>, SerialError> {
        let ports = serialport::available_ports().map_err(|err| SerialError::List {
            message: err.to_string(),
        })?;

        Ok(ports
            .into_iter()
            .map(|info| {
                let mut out = SerialPortInfo {
                    path: info.port_name,
                    manufacturer: None,
                    serial_number: None,
                    pnp_id: None,
                    location_id: None,
                    product_id: None,
                    vendor_id: None,
                };
                if let SerialPortType::UsbPort(usb) = info.port_type {
                    out.vendor_id = Some(format!("{:04x}", usb.vid));
                    out.product_id = Some(format!("{:04x}", usb.pid));
                    out.serial_number = usb.serial_number;
                    out.manufacturer = usb.manufacturer;
                }
                out
            })
            .collect())
    }

    fn open(&self, options: &SerialOpenOptions) -> Result<Box<dyn SerialPortIo>, SerialError> {
        let path = &options.path;
        let cfg = &options.config;

        let data_bits = match cfg.data_bits {
            SerialDataBits::Five => DataBits::Five,
            SerialDataBits::Six => DataBits::Six,
            SerialDataBits::Seven => DataBits::Seven,
            SerialDataBits::Eight => DataBits::Eight,
        };
        let stop_bits = match cfg.stop_bits {
            SerialStopBits::One => StopBits::One,
            SerialStopBits::Two => StopBits::Two,
            SerialStopBits::OnePointFive => {
                return Err(SerialError::UnsupportedConfig {
                    path: path.clone(),
                    message: "1.5 stop bits is not supported by serialport".to_owned(),
                });
            }
        };
        let parity = match cfg.parity {
            SerialParity::None => Parity::None,
            SerialParity::Odd => Parity::Odd,
            SerialParity::Even => Parity::Even,
            SerialParity::Mark | SerialParity::Space => {
                return Err(SerialError::UnsupportedConfig {
                    path: path.clone(),
                    message: format!("{:?} parity is not supported by serialport", cfg.parity),
                });
            }
        };

        let mut port = serialport::new(path, cfg.baud_rate)
            .data_bits(data_bits)
            .stop_bits(stop_bits)
            .parity(parity)
            .timeout(Duration::from_millis(50))
            .open()
            .map_err(|err| SerialError::Open {
                path: path.clone(),
                message: err.to_string(),
            })?;

        port.write_data_terminal_ready(cfg.dtr)
            .map_err(|err| SerialError::Open {
                path: path.clone(),
                message: format!("failed to set DTR: {err}"),
            })?;
        port.write_request_to_send(cfg.rts)
            .map_err(|err| SerialError::Open {
                path: path.clone(),
                message: format!("failed to set RTS: {err}"),
            })?;

        Ok(Box::new(SystemSerialPort {
            path: path.clone(),
            port: Some(port),
            current_timeout: Duration::from_millis(50),
        }))
    }
}

struct SystemSerialPort {
    path: String,
    port: Option<Box<dyn serialport::SerialPort>>,
    current_timeout: Duration,
}

impl SystemSerialPort {
    fn port_mut(
        &mut self,
        operation: SerialOperation,
    ) -> Result<&mut Box<dyn serialport::SerialPort>, SerialError> {
        self.port
            .as_mut()
            .ok_or_else(|| SerialError::ConnectionClosed {
                path: self.path.clone(),
                operation,
            })
    }
}

impl SerialPortIo for SystemSerialPort {
    fn read_chunk(
        &mut self,
        buf: &mut [u8],
        timeout: Duration,
    ) -> Result<ReadOutcome, SerialError> {
        let clamped = timeout.max(Duration::from_millis(1));
        if self.current_timeout != clamped {
            let path = self.path.clone();
            self.port_mut(SerialOperation::Read)?
                .set_timeout(clamped)
                .map_err(|err| SerialError::Io {
                    path,
                    operation: SerialOperation::Read,
                    message: err.to_string(),
                })?;
            self.current_timeout = clamped;
        }

        let path = self.path.clone();
        match self.port_mut(SerialOperation::Read)?.read(buf) {
            Ok(0) => Err(SerialError::ConnectionClosed {
                path,
                operation: SerialOperation::Read,
            }),
            Ok(n) => Ok(ReadOutcome::Bytes(n)),
            Err(err) if err.kind() == io::ErrorKind::TimedOut => Ok(ReadOutcome::Timeout),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => Ok(ReadOutcome::Timeout),
            Err(err) => Err(SerialError::Io {
                path,
                operation: SerialOperation::Read,
                message: err.to_string(),
            }),
        }
    }

    fn write_all_and_flush(&mut self, bytes: &[u8]) -> Result<(), SerialError> {
        let path = self.path.clone();
        let port = self.port_mut(SerialOperation::Write)?;
        port.write_all(bytes).map_err(|err| SerialError::Io {
            path: path.clone(),
            operation: SerialOperation::Write,
            message: err.to_string(),
        })?;
        port.flush().map_err(|err| SerialError::Io {
            path,
            operation: SerialOperation::Drain,
            message: err.to_string(),
        })
    }

    fn poll_alive(&mut self) -> Result<(), SerialError> {
        let path = self.path.clone();
        let port = self.port_mut(SerialOperation::Read)?;
        match port.bytes_to_read() {
            Ok(_) => Ok(()),
            Err(err) => match err.kind() {
                serialport::ErrorKind::NoDevice => Err(SerialError::ConnectionClosed {
                    path,
                    operation: SerialOperation::Read,
                }),
                serialport::ErrorKind::Io(
                    io::ErrorKind::BrokenPipe
                    | io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::NotFound
                    | io::ErrorKind::PermissionDenied,
                ) => Err(SerialError::Io {
                    path,
                    operation: SerialOperation::Read,
                    message: err.to_string(),
                }),
                _ => Ok(()),
            },
        }
    }

    fn close(&mut self) -> Result<(), SerialError> {
        // Dropping the boxed SerialPort closes the OS handle cleanly.
        self.port.take();
        Ok(())
    }
}
