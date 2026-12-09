use std::collections::VecDeque;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use thiserror::Error;
use tokio::sync::{oneshot, watch};

use crate::protocol::{
    FirmwareStatus, FrameEncodeError, FrameParseError, FrameParser, MessageType, ParseEvent,
    VSCOPE_FRAME_TIMEOUT_MILLIS, encode_frame,
};
use crate::serial::transport::{ReadOutcome, SerialError, SerialPortIo};

const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(25);
const READ_BUF_LEN: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DeviceError {
    #[error("transport error on {path}: {source}")]
    Transport {
        path: String,
        #[source]
        source: SerialError,
    },
    #[error("request {request_type:?} on {path} timed out after {timeout_millis}ms")]
    ResponseTimeout {
        path: String,
        request_type: MessageType,
        timeout_millis: u64,
    },
    #[error("session closed on {path} for {request_type:?}: {reason}")]
    SessionClosed {
        path: String,
        request_type: MessageType,
        reason: String,
    },
    #[error("firmware error {status_name} ({status:?}) on {path} for {request_type:?}")]
    Firmware {
        path: String,
        request_type: MessageType,
        status: FirmwareStatus,
        status_name: &'static str,
    },
    #[error("decode error on {path} for {message_type:?}: {reason}")]
    Decode {
        path: String,
        message_type: MessageType,
        reason: String,
    },
    #[error(transparent)]
    FrameEncode(#[from] FrameEncodeError),
    #[error(transparent)]
    FrameParse(#[from] FrameParseError),
    #[error("unexpected response {response_type:?} on {path} for {request_type:?}")]
    UnexpectedResponse {
        path: String,
        request_type: MessageType,
        response_type: MessageType,
    },
    #[error("invalid argument for {operation} on {path}: {reason}")]
    InvalidArgument {
        path: String,
        operation: &'static str,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionClosed {
    Graceful,
    Lost(DeviceError),
}

#[derive(Debug, Clone, Copy, Default)]
pub struct RequestOptions {
    pub retry_attempts: Option<u32>,
}

#[derive(Debug, Clone, Copy)]
pub struct ClientConfig {
    pub request_timeout: Duration,
    pub retry_attempts: u32,
    pub frame_timeout_millis: u64,
    pub idle_poll_interval: Duration,
}

impl ClientConfig {
    pub fn new(request_timeout: Duration, retry_attempts: u32) -> Self {
        Self {
            request_timeout,
            retry_attempts,
            frame_timeout_millis: VSCOPE_FRAME_TIMEOUT_MILLIS,
            idle_poll_interval: IDLE_POLL_INTERVAL,
        }
    }
}

struct PendingRequest {
    request_type: MessageType,
    response_type: MessageType,
    payload: Vec<u8>,
    retry_attempts: u32,
    reply: oneshot::Sender<Result<Vec<u8>, DeviceError>>,
}

enum ClientCommand {
    Request(PendingRequest),
    Close(oneshot::Sender<Result<(), SerialError>>),
}

#[derive(Clone)]
pub struct VScopeClient {
    path: String,
    default_retry_attempts: u32,
    cmd_tx: mpsc::Sender<ClientCommand>,
    closed_rx: watch::Receiver<Option<SessionClosed>>,
}

impl VScopeClient {
    pub fn spawn(
        path: impl Into<String>,
        port: Box<dyn SerialPortIo>,
        config: ClientConfig,
    ) -> Result<Self, SerialError> {
        let path = path.into();
        let (cmd_tx, cmd_rx) = mpsc::channel();
        let (closed_tx, closed_rx) = watch::channel(None);

        let worker_path = path.clone();
        let thread_name = format!("vscope-serial-{}", short_path_label(&path));
        thread::Builder::new()
            .name(thread_name)
            .spawn(move || {
                run_worker(worker_path, port, config, cmd_rx, closed_tx);
            })
            .map_err(|err| SerialError::Open {
                path: path.clone(),
                message: format!("failed to spawn serial worker thread: {err}"),
            })?;

        Ok(Self {
            path,
            default_retry_attempts: config.retry_attempts,
            cmd_tx,
            closed_rx,
        })
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub async fn request(
        &self,
        request_type: MessageType,
        response_type: MessageType,
        payload: Vec<u8>,
        options: RequestOptions,
    ) -> Result<Vec<u8>, DeviceError> {
        if let Some(closed) = self.closed_rx.borrow().as_ref() {
            return Err(DeviceError::SessionClosed {
                path: self.path.clone(),
                request_type,
                reason: close_reason(closed),
            });
        }

        let (reply_tx, reply_rx) = oneshot::channel();
        let cmd = ClientCommand::Request(PendingRequest {
            request_type,
            response_type,
            payload,
            retry_attempts: options
                .retry_attempts
                .unwrap_or(self.default_retry_attempts),
            reply: reply_tx,
        });

        if self.cmd_tx.send(cmd).is_err() {
            let reason = self
                .closed_rx
                .borrow()
                .as_ref()
                .map_or_else(|| "closed".to_owned(), close_reason);
            return Err(DeviceError::SessionClosed {
                path: self.path.clone(),
                request_type,
                reason,
            });
        }

        match reply_rx.await {
            Ok(result) => result,
            Err(_) => {
                let reason = self
                    .closed_rx
                    .borrow()
                    .as_ref()
                    .map_or_else(|| "closed".to_owned(), close_reason);
                Err(DeviceError::SessionClosed {
                    path: self.path.clone(),
                    request_type,
                    reason,
                })
            }
        }
    }

    pub async fn wait_closed(&self) -> Result<(), DeviceError> {
        let mut rx = self.closed_rx.clone();
        loop {
            if let Some(closed) = rx.borrow_and_update().clone() {
                return match closed {
                    SessionClosed::Graceful => Ok(()),
                    SessionClosed::Lost(err) => Err(err),
                };
            }
            if rx.changed().await.is_err() {
                return Ok(());
            }
        }
    }

    pub async fn close(&self) -> Result<(), SerialError> {
        if self.closed_rx.borrow().is_some() {
            return Ok(());
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.cmd_tx.send(ClientCommand::Close(reply_tx)).is_err() {
            return Ok(());
        }
        reply_rx.await.unwrap_or(Ok(()))
    }
}

fn short_path_label(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn close_reason(closed: &SessionClosed) -> String {
    match closed {
        SessionClosed::Graceful => "closed".to_owned(),
        SessionClosed::Lost(err) => err.to_string(),
    }
}

fn run_worker(
    path: String,
    mut port: Box<dyn SerialPortIo>,
    config: ClientConfig,
    cmd_rx: mpsc::Receiver<ClientCommand>,
    closed_tx: watch::Sender<Option<SessionClosed>>,
) {
    let started = Instant::now();
    let mut parser = FrameParser::new(config.frame_timeout_millis);
    let mut pending_events: VecDeque<ParseEvent> = VecDeque::new();
    let mut read_buf = [0u8; READ_BUF_LEN];

    loop {
        match cmd_rx.recv_timeout(config.idle_poll_interval) {
            Ok(ClientCommand::Close(reply)) => {
                let close_res = port.close();
                if close_res.is_ok() {
                    closed_tx.send_replace(Some(SessionClosed::Graceful));
                    let _ = reply.send(Ok(()));
                    return;
                }
                let _ = reply.send(close_res);
            }
            Ok(ClientCommand::Request(req)) => {
                if req.reply.is_closed() {
                    continue;
                }
                let fatal = handle_request(
                    &path,
                    port.as_mut(),
                    &config,
                    started,
                    &mut parser,
                    &mut pending_events,
                    &mut read_buf,
                    req,
                );
                if let Some(fatal_err) = fatal {
                    let _ = port.close();
                    closed_tx.send_replace(Some(SessionClosed::Lost(fatal_err)));
                    drain_remaining_commands(&path, &cmd_rx, &closed_tx);
                    return;
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Err(err) = port.poll_alive() {
                    let fatal = DeviceError::Transport {
                        path: path.clone(),
                        source: err,
                    };
                    let _ = port.close();
                    closed_tx.send_replace(Some(SessionClosed::Lost(fatal)));
                    drain_remaining_commands(&path, &cmd_rx, &closed_tx);
                    return;
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                let _ = port.close();
                closed_tx.send_replace(Some(SessionClosed::Graceful));
                return;
            }
        }
    }
}

fn drain_remaining_commands(
    path: &str,
    cmd_rx: &mpsc::Receiver<ClientCommand>,
    closed_tx: &watch::Sender<Option<SessionClosed>>,
) {
    let reason = closed_tx
        .borrow()
        .as_ref()
        .map_or_else(|| "closed".to_owned(), close_reason);

    while let Ok(cmd) = cmd_rx.try_recv() {
        match cmd {
            ClientCommand::Close(reply) => {
                let _ = reply.send(Ok(()));
            }
            ClientCommand::Request(req) => {
                let _ = req.reply.send(Err(DeviceError::SessionClosed {
                    path: path.to_owned(),
                    request_type: req.request_type,
                    reason: reason.clone(),
                }));
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_request(
    path: &str,
    port: &mut dyn SerialPortIo,
    config: &ClientConfig,
    started: Instant,
    parser: &mut FrameParser,
    pending_events: &mut VecDeque<ParseEvent>,
    read_buf: &mut [u8],
    req: PendingRequest,
) -> Option<DeviceError> {
    let encoded = match encode_frame(req.request_type, &req.payload) {
        Ok(bytes) => bytes,
        Err(err) => {
            let _ = req.reply.send(Err(DeviceError::FrameEncode(err)));
            return None;
        }
    };

    for attempt in 0..=req.retry_attempts {
        let deadline = Instant::now() + config.request_timeout;

        if let Err(source) = port.write_all_and_flush(&encoded) {
            let err = DeviceError::Transport {
                path: path.to_owned(),
                source,
            };
            let _ = req.reply.send(Err(err.clone()));
            return Some(err);
        }

        let event = match read_next_event(
            path,
            port,
            req.request_type,
            config.request_timeout,
            deadline,
            started,
            parser,
            pending_events,
            read_buf,
        ) {
            Ok(event) => event,
            Err(fatal_err) => {
                let _ = req.reply.send(Err(fatal_err.clone()));
                return Some(fatal_err);
            }
        };

        match event {
            // A CRC-corrupted / invalid frame was fully consumed by the parser,
            // so the request/response queue stays aligned and retrying is safe.
            ParseEvent::InvalidFrame(parse_err) => {
                if attempt < req.retry_attempts {
                    continue;
                }
                let _ = req.reply.send(Err(DeviceError::FrameParse(parse_err)));
                return None;
            }
            ParseEvent::Frame(frame) => {
                if frame.msg_type == MessageType::Error {
                    let (status, status_name) =
                        FirmwareStatus::decode_with_name(frame.payload.first().copied());
                    let _ = req.reply.send(Err(DeviceError::Firmware {
                        path: path.to_owned(),
                        request_type: req.request_type,
                        status,
                        status_name,
                    }));
                    return None;
                }
                if frame.msg_type != req.response_type {
                    let _ = req.reply.send(Err(DeviceError::UnexpectedResponse {
                        path: path.to_owned(),
                        request_type: req.request_type,
                        response_type: frame.msg_type,
                    }));
                    return None;
                }
                let _ = req.reply.send(Ok(frame.payload));
                return None;
            }
        }
    }

    None
}

#[allow(clippy::too_many_arguments)]
fn read_next_event(
    path: &str,
    port: &mut dyn SerialPortIo,
    request_type: MessageType,
    timeout: Duration,
    deadline: Instant,
    started: Instant,
    parser: &mut FrameParser,
    pending_events: &mut VecDeque<ParseEvent>,
    read_buf: &mut [u8],
) -> Result<ParseEvent, DeviceError> {
    loop {
        if let Some(event) = pending_events.pop_front() {
            return Ok(event);
        }

        let now = Instant::now();
        if now >= deadline {
            return Err(DeviceError::ResponseTimeout {
                path: path.to_owned(),
                request_type,
                timeout_millis: timeout.as_millis() as u64,
            });
        }

        let remaining = deadline.saturating_duration_since(now);
        match port.read_chunk(read_buf, remaining) {
            Ok(ReadOutcome::Bytes(n)) => {
                let now_millis = started.elapsed().as_millis() as u64;
                for event in parser.push_events(&read_buf[..n], now_millis) {
                    pending_events.push_back(event);
                }
            }
            Ok(ReadOutcome::Timeout) => {
                if Instant::now() >= deadline {
                    return Err(DeviceError::ResponseTimeout {
                        path: path.to_owned(),
                        request_type,
                        timeout_millis: timeout.as_millis() as u64,
                    });
                }
            }
            Err(source) => {
                return Err(DeviceError::Transport {
                    path: path.to_owned(),
                    source,
                });
            }
        }
    }
}
