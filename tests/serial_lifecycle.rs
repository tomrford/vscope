#![allow(clippy::expect_used)]

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use vscope::model::{SerialConfig, TriggerMode};
use vscope::protocol::{
    ByteReader, ByteWriter, DeviceState, DeviceTiming, DeviceTrigger, Endianness, FirmwareStatus,
    Frame, FrameParser, MessageType, STATUS_FLAG_SNAPSHOT_VALID, encode_frame,
};
use vscope::serial::{
    DeviceError, DeviceManager, ManagerError, OpenDeviceOptions, ReadOutcome, RequestOptions,
    SerialDriver, SerialError, SerialEvent, SerialOpenOptions, SerialOperation, SerialPortInfo,
    SerialPortIo,
};

#[derive(Clone)]
struct FakeFirmwareSpec {
    path: String,
    device_name: String,
    endianness: Endianness,
    channel_count: u8,
    buffer_size: u16,
    isr_khz: u16,
    variables: Vec<String>,
    rt_labels: Vec<String>,
    initial_state: DeviceState,
}

impl FakeFirmwareSpec {
    fn default_at(path: &str, name: &str) -> Self {
        Self {
            path: path.to_owned(),
            device_name: name.to_owned(),
            endianness: Endianness::Little,
            channel_count: 3,
            buffer_size: 40,
            isr_khz: 10,
            variables: (0..18).map(|i| format!("var_{i:02}")).collect(),
            rt_labels: vec!["kp".to_owned(), "ki".to_owned()],
            initial_state: DeviceState::Halted,
        }
    }
}

enum Fault {
    CorruptNextCrc,
    DropNextReply,
    FirmwareError(FirmwareStatus),
    UnexpectedType(MessageType),
}

struct FirmwareState {
    spec: FakeFirmwareSpec,
    state: DeviceState,
    snapshot_valid: bool,
    divider: u32,
    pre_trig: u32,
    channel_map: Vec<u8>,
    rt_values: Vec<f32>,
    trigger: DeviceTrigger,
    frame_values: Vec<f32>,
    snapshot_samples: Vec<f32>,
    parser: FrameParser,
    tx_queue: VecDeque<u8>,
    opened_signals: Option<(bool, bool)>,
    closed: bool,
    request_counts: HashMap<MessageType, usize>,
    faults: VecDeque<Fault>,
    disconnect_on_poll: bool,
}

impl FirmwareState {
    fn new(spec: FakeFirmwareSpec) -> Self {
        let channel_count = usize::from(spec.channel_count);
        let rt_count = spec.rt_labels.len();
        let total_floats = usize::from(spec.buffer_size) * channel_count;
        let snapshot_samples = (0..total_floats)
            .map(|i| (i as f32) * 0.25 - 10.0)
            .collect();

        Self {
            state: spec.initial_state,
            snapshot_valid: true,
            divider: 2,
            pre_trig: 10,
            channel_map: (0..spec.channel_count).collect(),
            rt_values: vec![1.0; rt_count],
            trigger: DeviceTrigger {
                threshold: 0.0,
                channel: 0,
                mode: TriggerMode::Disabled,
            },
            frame_values: (0..channel_count).map(|i| (i as f32) + 0.5).collect(),
            snapshot_samples,
            parser: FrameParser::default(),
            tx_queue: VecDeque::new(),
            opened_signals: None,
            closed: false,
            request_counts: HashMap::new(),
            faults: VecDeque::new(),
            disconnect_on_poll: false,
            spec,
        }
    }

    fn handle_rx(&mut self, bytes: &[u8]) {
        for frame in self.parser.push(bytes, 0) {
            *self.request_counts.entry(frame.msg_type).or_insert(0) += 1;

            if let Some(fault) = self.faults.pop_front() {
                match fault {
                    Fault::DropNextReply => continue,
                    Fault::FirmwareError(status) => {
                        self.enqueue_frame(MessageType::Error, &[status as u8]);
                        continue;
                    }
                    Fault::UnexpectedType(wrong) => {
                        self.enqueue_frame(wrong, &[]);
                        continue;
                    }
                    Fault::CorruptNextCrc => {
                        if let Some((resp_type, payload)) = self.process_frame(&frame) {
                            let mut wire = encode_frame(resp_type, &payload).expect("encode");
                            let last = wire.len() - 1;
                            wire[last] ^= 0xff;
                            self.tx_queue.extend(wire);
                        }
                        continue;
                    }
                }
            }

            if let Some((resp_type, payload)) = self.process_frame(&frame) {
                self.enqueue_frame(resp_type, &payload);
            }
        }
    }

    fn enqueue_frame(&mut self, msg_type: MessageType, payload: &[u8]) {
        let wire = encode_frame(msg_type, payload).expect("encode");
        self.tx_queue.extend(wire);
    }

    fn process_frame(&mut self, frame: &Frame) -> Option<(MessageType, Vec<u8>)> {
        let e = self.spec.endianness;
        match frame.msg_type {
            MessageType::GetInfo => {
                let mut w = ByteWriter::with_exact_len(26, e);
                w.u8(self.spec.channel_count)
                    .u16(self.spec.buffer_size)
                    .u16(self.spec.isr_khz)
                    .u8(self.spec.variables.len() as u8)
                    .u8(self.spec.rt_labels.len() as u8)
                    .u8(0)
                    .u8(16)
                    .u8(e as u8)
                    .fixed_string(&self.spec.device_name, 16);
                Some((MessageType::GetInfo, w.finish().expect("info")))
            }
            MessageType::GetStatus => {
                let flags = if self.snapshot_valid {
                    STATUS_FLAG_SNAPSHOT_VALID
                } else {
                    0
                };
                Some((
                    MessageType::GetStatus,
                    vec![self.state as u8, DeviceState::Halted as u8, flags],
                ))
            }
            MessageType::SetState => {
                let requested = DeviceState::try_from(frame.payload[0]).expect("valid state");
                if requested == DeviceState::Acquiring {
                    self.snapshot_valid = false;
                }
                self.state = requested;
                let flags = if self.snapshot_valid {
                    STATUS_FLAG_SNAPSHOT_VALID
                } else {
                    0
                };
                Some((
                    MessageType::SetState,
                    vec![self.state as u8, requested as u8, flags],
                ))
            }
            MessageType::GetVarList => Some((
                MessageType::GetVarList,
                encode_name_page(&self.spec.variables, &frame.payload),
            )),
            MessageType::GetRtLabels => Some((
                MessageType::GetRtLabels,
                encode_name_page(&self.spec.rt_labels, &frame.payload),
            )),
            MessageType::GetChannelMap => {
                Some((MessageType::GetChannelMap, self.channel_map.clone()))
            }
            MessageType::SetChannelMap => {
                let ch = frame.payload[0];
                let var = frame.payload[1];
                self.channel_map[usize::from(ch)] = var;
                Some((MessageType::SetChannelMap, vec![ch, var]))
            }
            MessageType::GetTiming => {
                let mut w = ByteWriter::with_exact_len(8, e);
                w.u32(self.divider).u32(self.pre_trig);
                Some((MessageType::GetTiming, w.finish().expect("timing")))
            }
            MessageType::SetTiming => {
                let mut r = ByteReader::new(&frame.payload, e);
                self.divider = r.u32().expect("divider");
                self.pre_trig = r.u32().expect("pre_trig");
                let mut w = ByteWriter::with_exact_len(8, e);
                w.u32(self.divider).u32(self.pre_trig);
                Some((MessageType::SetTiming, w.finish().expect("timing")))
            }
            MessageType::GetTrigger => {
                let mut w = ByteWriter::with_exact_len(6, e);
                w.f32(self.trigger.threshold)
                    .u8(self.trigger.channel)
                    .u8(vscope::protocol::WireTriggerMode::from(self.trigger.mode) as u8);
                Some((MessageType::GetTrigger, w.finish().expect("trigger")))
            }
            MessageType::SetTrigger => {
                let mut r = ByteReader::new(&frame.payload, e);
                let threshold = r.f32().expect("threshold");
                let channel = r.u8().expect("channel");
                let mode = TriggerMode::from(
                    vscope::protocol::WireTriggerMode::try_from(r.u8().expect("mode"))
                        .expect("mode"),
                );
                self.trigger = DeviceTrigger {
                    threshold,
                    channel,
                    mode,
                };
                let mut w = ByteWriter::with_exact_len(6, e);
                w.f32(threshold)
                    .u8(channel)
                    .u8(vscope::protocol::WireTriggerMode::from(mode) as u8);
                Some((MessageType::SetTrigger, w.finish().expect("trigger")))
            }
            MessageType::GetRtBuffer => {
                let idx = usize::from(frame.payload[0]);
                let mut w = ByteWriter::with_exact_len(4, e);
                w.f32(self.rt_values[idx]);
                Some((MessageType::GetRtBuffer, w.finish().expect("rt")))
            }
            MessageType::SetRtBuffer => {
                let mut r = ByteReader::new(&frame.payload, e);
                let idx = usize::from(r.u8().expect("idx"));
                let val = r.f32().expect("val");
                self.rt_values[idx] = val;
                let mut w = ByteWriter::with_exact_len(4, e);
                w.f32(val);
                Some((MessageType::SetRtBuffer, w.finish().expect("rt")))
            }
            MessageType::GetFrame => {
                let mut w = ByteWriter::with_exact_len(self.frame_values.len() * 4, e);
                for &v in &self.frame_values {
                    w.f32(v);
                }
                Some((MessageType::GetFrame, w.finish().expect("frame")))
            }
            MessageType::GetSnapshotHeader => {
                let len = self.channel_map.len() + 4 + 4 + 4 + 1 + 1 + self.rt_values.len() * 4;
                let mut w = ByteWriter::with_exact_len(len, e);
                for &ch in &self.channel_map {
                    w.u8(ch);
                }
                w.u32(self.divider)
                    .u32(self.pre_trig)
                    .f32(self.trigger.threshold)
                    .u8(self.trigger.channel)
                    .u8(vscope::protocol::WireTriggerMode::from(self.trigger.mode) as u8);
                for &rt in &self.rt_values {
                    w.f32(rt);
                }
                Some((MessageType::GetSnapshotHeader, w.finish().expect("header")))
            }
            MessageType::GetSnapshotData => {
                let mut r = ByteReader::new(&frame.payload, e);
                let start = usize::from(r.u16().expect("start"));
                let count = usize::from(r.u8().expect("count"));
                let ch = usize::from(self.spec.channel_count);
                let slice = &self.snapshot_samples[start * ch..(start + count) * ch];
                let mut w = ByteWriter::with_exact_len(slice.len() * 4, e);
                for &v in slice {
                    w.f32(v);
                }
                Some((MessageType::GetSnapshotData, w.finish().expect("data")))
            }
            MessageType::Error => None,
        }
    }
}

fn encode_name_page(names: &[String], request_payload: &[u8]) -> Vec<u8> {
    let start = usize::from(request_payload[0]);
    let page_max = 10usize; // Forces multi-page fetching when >10 names.
    let slice = if start < names.len() {
        let end = (start + page_max).min(names.len());
        &names[start..end]
    } else {
        &[]
    };
    let mut w = ByteWriter::with_exact_len(3 + slice.len() * 16, Endianness::Little);
    w.u8(names.len() as u8)
        .u8(start as u8)
        .u8(slice.len() as u8);
    for name in slice {
        w.fixed_string(name, 16);
    }
    w.finish().expect("name page")
}

struct FakePortIo {
    path: String,
    state: Arc<Mutex<FirmwareState>>,
}

impl SerialPortIo for FakePortIo {
    fn read_chunk(
        &mut self,
        buf: &mut [u8],
        timeout: Duration,
    ) -> Result<ReadOutcome, SerialError> {
        let mut guard = self.state.lock().expect("lock");
        if guard.closed {
            return Err(SerialError::ConnectionClosed {
                path: self.path.clone(),
                operation: SerialOperation::Read,
            });
        }
        if !guard.tx_queue.is_empty() {
            let mut n = 0;
            while n < buf.len() {
                if let Some(byte) = guard.tx_queue.pop_front() {
                    buf[n] = byte;
                    n += 1;
                } else {
                    break;
                }
            }
            return Ok(ReadOutcome::Bytes(n));
        }
        drop(guard);
        std::thread::sleep(timeout.min(Duration::from_millis(10)));
        Ok(ReadOutcome::Timeout)
    }

    fn write_all_and_flush(&mut self, bytes: &[u8]) -> Result<(), SerialError> {
        let mut guard = self.state.lock().expect("lock");
        if guard.closed {
            return Err(SerialError::ConnectionClosed {
                path: self.path.clone(),
                operation: SerialOperation::Write,
            });
        }
        guard.handle_rx(bytes);
        Ok(())
    }

    fn poll_alive(&mut self) -> Result<(), SerialError> {
        let guard = self.state.lock().expect("lock");
        if guard.disconnect_on_poll {
            return Err(SerialError::ConnectionClosed {
                path: self.path.clone(),
                operation: SerialOperation::Read,
            });
        }
        Ok(())
    }

    fn close(&mut self) -> Result<(), SerialError> {
        let mut guard = self.state.lock().expect("lock");
        guard.closed = true;
        Ok(())
    }
}

struct FakeDriver {
    devices: HashMap<String, Arc<Mutex<FirmwareState>>>,
}

impl FakeDriver {
    fn new(specs: Vec<FakeFirmwareSpec>) -> (Self, HashMap<String, Arc<Mutex<FirmwareState>>>) {
        let mut devices = HashMap::new();
        for spec in specs {
            let path = spec.path.clone();
            devices.insert(path, Arc::new(Mutex::new(FirmwareState::new(spec))));
        }
        (
            Self {
                devices: devices.clone(),
            },
            devices,
        )
    }
}

impl SerialDriver for FakeDriver {
    fn list_ports(&self) -> Result<Vec<SerialPortInfo>, SerialError> {
        Ok(self
            .devices
            .keys()
            .map(|path| SerialPortInfo {
                path: path.clone(),
                manufacturer: Some("vscope-sim".to_owned()),
                serial_number: None,
                pnp_id: None,
                location_id: None,
                product_id: Some("1234".to_owned()),
                vendor_id: Some("0483".to_owned()),
            })
            .collect())
    }

    fn open(&self, options: &SerialOpenOptions) -> Result<Box<dyn SerialPortIo>, SerialError> {
        let state = self
            .devices
            .get(&options.path)
            .ok_or_else(|| SerialError::Open {
                path: options.path.clone(),
                message: "port not found".to_owned(),
            })?;
        {
            let mut guard = state.lock().expect("lock");
            guard.closed = false;
            guard.disconnect_on_poll = false;
            guard.opened_signals = Some((options.config.dtr, options.config.rts));
        }
        Ok(Box::new(FakePortIo {
            path: options.path.clone(),
            state: Arc::clone(state),
        }))
    }
}

#[tokio::test]
async fn full_big_endian_device_lifecycle_and_snapshot_collection() {
    let mut spec = FakeFirmwareSpec::default_at("/dev/tty.be", "scope-be");
    spec.endianness = Endianness::Big;
    let (driver, states) = FakeDriver::new(vec![spec]);
    let manager = DeviceManager::new(Arc::new(driver));

    let device = manager
        .open_device(OpenDeviceOptions::new(
            "/dev/tty.be",
            SerialConfig::default(),
        ))
        .await
        .expect("open device");

    // Verify DTR/RTS asserted and paginated metadata hydrated.
    {
        let guard = states["/dev/tty.be"].lock().expect("lock");
        assert_eq!(guard.opened_signals, Some((true, true)));
    }
    let meta = device.metadata();
    assert_eq!(meta.info.device_name, "scope-be");
    assert_eq!(meta.variables.len(), 18);
    assert_eq!(meta.variables[17], "var_17");
    assert_eq!(meta.rt_labels, vec!["kp", "ki"]);
    assert_eq!(meta.channel_map, vec![0, 1, 2]);

    // Channel map update refreshes cached metadata.
    let next_map = device
        .set_channel_map(1, 12)
        .await
        .expect("set channel map");
    assert_eq!(next_map, vec![0, 12, 2]);
    assert_eq!(device.metadata().channel_map, vec![0, 12, 2]);

    // Timing, trigger, RT buffer round-trips on big-endian wire.
    let updated_timing = device
        .set_timing(DeviceTiming {
            total_duration_seconds: 0.016,
            pre_trigger_seconds: 0.004,
        })
        .await
        .expect("set timing");
    assert!((updated_timing.total_duration_seconds - 0.016).abs() < 1e-9);
    assert!((updated_timing.pre_trigger_seconds - 0.004).abs() < 1e-9);

    let updated_trigger = device
        .set_trigger(DeviceTrigger {
            threshold: 2.5,
            channel: 2,
            mode: TriggerMode::Rising,
        })
        .await
        .expect("set trigger");
    assert_eq!(updated_trigger.mode, TriggerMode::Rising);
    assert_eq!(updated_trigger.threshold, 2.5);

    let rt = device.set_rt_value(1, 3.75).await.expect("set rt");
    assert_eq!(rt, 3.75);
    assert_eq!(device.get_rt_value(1).await.expect("get rt"), 3.75);

    // Start + manual trigger sets acquiring and clears snapshot_valid.
    let running = device.start().await.expect("start");
    assert_eq!(running.state, DeviceState::Running);
    let trig_status = device.trigger().await.expect("trigger");
    assert_eq!(trig_status.state, DeviceState::Acquiring);
    assert!(!trig_status.snapshot_valid);

    // Multi-chunk snapshot collection normalizes big-endian f32s to canonical f32le.
    let header = device.get_snapshot_header().await.expect("snapshot header");
    assert_eq!(header.sample_count, 40);
    let bytes = device
        .collect_snapshot_bytes(Some(&header))
        .await
        .expect("collect snapshot");
    assert_eq!(bytes.len(), 40 * 3 * 4);
    let first = f32::from_le_bytes(bytes[0..4].try_into().expect("4 bytes"));
    let last_offset = bytes.len() - 4;
    let last = f32::from_le_bytes(bytes[last_offset..].try_into().expect("4 bytes"));
    assert_eq!(first, -10.0);
    assert_eq!(last, (119.0 * 0.25) - 10.0);

    // Graceful close resolves wait_closed with Ok(()).
    manager.remove_device("/dev/tty.be").await.expect("remove");
    assert!(device.wait_closed().await.is_ok());
}

#[tokio::test]
async fn misconfigured_device_skips_rt_labels_and_channel_map() {
    let mut spec = FakeFirmwareSpec::default_at("/dev/tty.mis", "scope-mis");
    spec.initial_state = DeviceState::Misconfigured;
    let (driver, _) = FakeDriver::new(vec![spec]);
    let manager = DeviceManager::new(Arc::new(driver));

    let device = manager
        .open_device(OpenDeviceOptions::new(
            "/dev/tty.mis",
            SerialConfig::default(),
        ))
        .await
        .expect("open misconfigured");
    let meta = device.metadata();
    assert_eq!(meta.variables.len(), 18);
    assert!(meta.rt_labels.is_empty());
    assert!(meta.channel_map.is_empty());
}

#[tokio::test]
async fn retries_crc_errors_but_not_firmware_errors_and_fails_session_on_timeout() {
    let spec = FakeFirmwareSpec::default_at("/dev/tty.faults", "scope-faults");
    let (driver, states) = FakeDriver::new(vec![spec]);
    let manager = DeviceManager::new(Arc::new(driver));
    let mut events = manager.subscribe_events();

    let mut opts = OpenDeviceOptions::new("/dev/tty.faults", SerialConfig::default());
    opts.request_timeout = Duration::from_millis(60);
    opts.retry_attempts = 2;

    let device = manager.open_device(opts).await.expect("open");
    assert!(matches!(
        events.recv().await.expect("event"),
        SerialEvent::DeviceOpened(_)
    ));

    // 1. Single CRC corruption retries transparently and succeeds.
    {
        let mut guard = states["/dev/tty.faults"].lock().expect("lock");
        guard.faults.push_back(Fault::CorruptNextCrc);
    }
    let frame = device
        .get_frame(RequestOptions::default())
        .await
        .expect("crc retry should succeed");
    assert_eq!(frame, vec![0.5, 1.5, 2.5]);

    // 2. Firmware error does NOT retry and keeps session alive.
    {
        let mut guard = states["/dev/tty.faults"].lock().expect("lock");
        guard
            .faults
            .push_back(Fault::FirmwareError(FirmwareStatus::NotReady));
    }
    let err = device
        .get_snapshot_header()
        .await
        .expect_err("expected firmware error");
    assert!(matches!(
        err,
        DeviceError::Firmware {
            status: FirmwareStatus::NotReady,
            status_name: "NOT_READY",
            ..
        }
    ));

    // 3. Unexpected response type does NOT retry and keeps session alive.
    {
        let mut guard = states["/dev/tty.faults"].lock().expect("lock");
        guard
            .faults
            .push_back(Fault::UnexpectedType(MessageType::GetTiming));
    }
    let err = device
        .get_frame(RequestOptions::default())
        .await
        .expect_err("expected unexpected response");
    assert!(matches!(
        err,
        DeviceError::UnexpectedResponse {
            request_type: MessageType::GetFrame,
            response_type: MessageType::GetTiming,
            ..
        }
    ));

    // 4. Dropped reply triggers fatal response timeout -> DeviceLost + session closed.
    {
        let mut guard = states["/dev/tty.faults"].lock().expect("lock");
        guard.faults.push_back(Fault::DropNextReply);
    }
    let err = device
        .get_frame(RequestOptions::default())
        .await
        .expect_err("expected timeout");
    assert!(matches!(err, DeviceError::ResponseTimeout { .. }));
    assert!(matches!(
        device.wait_closed().await,
        Err(DeviceError::ResponseTimeout { .. })
    ));

    let lost_event = tokio::time::timeout(Duration::from_secs(1), events.recv())
        .await
        .expect("lost event timeout")
        .expect("lost event");
    assert!(matches!(
        lost_event,
        SerialEvent::DeviceLost {
            cause: DeviceError::ResponseTimeout { .. },
            ..
        }
    ));
}

#[tokio::test]
async fn detects_idle_unplug_and_supports_parallel_devices() {
    let spec_a = FakeFirmwareSpec::default_at("/dev/tty.a", "scope-a");
    let spec_b = FakeFirmwareSpec::default_at("/dev/tty.b", "scope-b");
    let (driver, states) = FakeDriver::new(vec![spec_a, spec_b]);
    let manager = DeviceManager::new(Arc::new(driver));
    let mut events = manager.subscribe_events();

    let dev_a = manager
        .open_device(OpenDeviceOptions::new(
            "/dev/tty.a",
            SerialConfig::default(),
        ))
        .await
        .expect("open a");
    let dev_b = manager
        .open_device(OpenDeviceOptions::new(
            "/dev/tty.b",
            SerialConfig::default(),
        ))
        .await
        .expect("open b");

    // Duplicate open on same path is rejected.
    let dup = manager
        .open_device(OpenDeviceOptions::new(
            "/dev/tty.a",
            SerialConfig::default(),
        ))
        .await;
    assert!(matches!(dup, Err(ManagerError::AlreadyOpen { .. })));

    // Overlapping requests across both devices succeed independently.
    let (frame_a, frame_b) = tokio::join!(
        dev_a.get_frame(RequestOptions::default()),
        dev_b.get_frame(RequestOptions::default())
    );
    assert_eq!(frame_a.expect("a"), vec![0.5, 1.5, 2.5]);
    assert_eq!(frame_b.expect("b"), vec![0.5, 1.5, 2.5]);

    // Drain the two DeviceOpened events.
    let _ = events.recv().await.expect("open a event");
    let _ = events.recv().await.expect("open b event");

    // Simulate idle unplug on device A while device B stays healthy.
    {
        let mut guard = states["/dev/tty.a"].lock().expect("lock");
        guard.disconnect_on_poll = true;
    }

    let lost = tokio::time::timeout(Duration::from_secs(1), events.recv())
        .await
        .expect("idle unplug event")
        .expect("recv");
    assert!(matches!(
        lost,
        SerialEvent::DeviceLost { ref device, .. } if device.path == "/dev/tty.a"
    ));

    // Device B is completely unaffected.
    assert_eq!(
        dev_b
            .get_frame(RequestOptions::default())
            .await
            .expect("b alive"),
        vec![0.5, 1.5, 2.5]
    );
    assert_eq!(manager.list_devices().await.len(), 1);

    manager.close_all().await.expect("close all");
    assert!(manager.list_devices().await.is_empty());
}
