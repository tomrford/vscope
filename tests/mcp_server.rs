#![allow(clippy::expect_used)]

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

use vscope::core::RuntimeCore;
use vscope::device_setup::write_device_setup;
use vscope::model::TriggerMode;
use vscope::persistence::Persistence;
use vscope::protocol::{
    ByteReader, ByteWriter, DeviceState, DeviceTrigger, Endianness, Frame, FrameParser,
    MessageType, STATUS_FLAG_SNAPSHOT_VALID, WireTriggerMode, encode_frame,
};
use vscope::serial::{
    DeviceManager, ReadOutcome, SerialDriver, SerialError, SerialOpenOptions, SerialOperation,
    SerialPortInfo, SerialPortIo,
};
use vscope::server::build_router;

struct MockFirmware {
    path: String,
    state: DeviceState,
    snapshot_valid: bool,
    divider: u32,
    pre_trig: u32,
    channel_map: Vec<u8>,
    rt_values: Vec<f32>,
    trigger: DeviceTrigger,
    variables: Vec<String>,
    rt_labels: Vec<String>,
    parser: FrameParser,
    tx: VecDeque<u8>,
    closed: bool,
}

impl MockFirmware {
    fn new(path: &str) -> Self {
        Self {
            path: path.to_owned(),
            state: DeviceState::Halted,
            snapshot_valid: true,
            divider: 2,
            pre_trig: 4,
            channel_map: vec![0, 1],
            rt_values: vec![1.5, 2.5],
            trigger: DeviceTrigger {
                threshold: 0.25,
                channel: 0,
                mode: TriggerMode::Disabled,
            },
            variables: vec![
                "voltage".to_owned(),
                "current".to_owned(),
                "speed".to_owned(),
            ],
            rt_labels: vec!["kp".to_owned(), "ki".to_owned()],
            parser: FrameParser::default(),
            tx: VecDeque::new(),
            closed: false,
        }
    }

    fn handle(&mut self, bytes: &[u8]) {
        for frame in self.parser.push(bytes, 0) {
            let resp = self.respond(&frame);
            if let Some((msg_type, payload)) = resp {
                let wire = encode_frame(msg_type, &payload).expect("encode");
                self.tx.extend(wire);
            }
        }
    }

    fn respond(&mut self, frame: &Frame) -> Option<(MessageType, Vec<u8>)> {
        let e = Endianness::Little;
        match frame.msg_type {
            MessageType::GetInfo => {
                let mut w = ByteWriter::with_exact_len(26, e);
                w.u8(2) // channels
                    .u16(8) // buffer_size
                    .u16(10) // isr_khz
                    .u8(self.variables.len() as u8)
                    .u8(self.rt_labels.len() as u8)
                    .u8(0)
                    .u8(16)
                    .u8(e as u8)
                    .fixed_string("fake-scope", 16);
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
                let req = DeviceState::try_from(frame.payload[0]).expect("state");
                if req == DeviceState::Acquiring {
                    self.snapshot_valid = false;
                }
                self.state = req;
                let flags = if self.snapshot_valid {
                    STATUS_FLAG_SNAPSHOT_VALID
                } else {
                    0
                };
                Some((
                    MessageType::SetState,
                    vec![self.state as u8, req as u8, flags],
                ))
            }
            MessageType::GetVarList => {
                Some((MessageType::GetVarList, encode_names(&self.variables)))
            }
            MessageType::GetRtLabels => {
                Some((MessageType::GetRtLabels, encode_names(&self.rt_labels)))
            }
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
                    .u8(WireTriggerMode::from(self.trigger.mode) as u8);
                Some((MessageType::GetTrigger, w.finish().expect("trigger")))
            }
            MessageType::SetTrigger => {
                let mut r = ByteReader::new(&frame.payload, e);
                let threshold = r.f32().expect("t");
                let channel = r.u8().expect("c");
                let mode =
                    TriggerMode::from(WireTriggerMode::try_from(r.u8().expect("m")).expect("mode"));
                self.trigger = DeviceTrigger {
                    threshold,
                    channel,
                    mode,
                };
                let mut w = ByteWriter::with_exact_len(6, e);
                w.f32(threshold)
                    .u8(channel)
                    .u8(WireTriggerMode::from(mode) as u8);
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
                let mut w = ByteWriter::with_exact_len(8, e);
                w.f32(12.5).f32(-3.25);
                Some((MessageType::GetFrame, w.finish().expect("frame")))
            }
            MessageType::GetSnapshotHeader => {
                let len = 2 + 4 + 4 + 4 + 1 + 1 + 8;
                let mut w = ByteWriter::with_exact_len(len, e);
                for &c in &self.channel_map {
                    w.u8(c);
                }
                w.u32(self.divider)
                    .u32(self.pre_trig)
                    .f32(self.trigger.threshold)
                    .u8(self.trigger.channel)
                    .u8(WireTriggerMode::from(self.trigger.mode) as u8)
                    .f32(self.rt_values[0])
                    .f32(self.rt_values[1]);
                Some((MessageType::GetSnapshotHeader, w.finish().expect("hdr")))
            }
            MessageType::GetSnapshotData => {
                let mut r = ByteReader::new(&frame.payload, e);
                let start = usize::from(r.u16().expect("start"));
                let count = usize::from(r.u8().expect("count"));
                let mut w = ByteWriter::with_exact_len(count * 2 * 4, e);
                for sample in start..start + count {
                    w.f32(sample as f32).f32(-(sample as f32));
                }
                Some((MessageType::GetSnapshotData, w.finish().expect("data")))
            }
            MessageType::Error => None,
        }
    }
}

fn encode_names(names: &[String]) -> Vec<u8> {
    let mut w = ByteWriter::with_exact_len(3 + names.len() * 16, Endianness::Little);
    w.u8(names.len() as u8).u8(0).u8(names.len() as u8);
    for name in names {
        w.fixed_string(name, 16);
    }
    w.finish().expect("names")
}

struct MockPort(Arc<Mutex<MockFirmware>>);

impl SerialPortIo for MockPort {
    fn read_chunk(
        &mut self,
        buf: &mut [u8],
        timeout: Duration,
    ) -> Result<ReadOutcome, SerialError> {
        let mut guard = self.0.lock().expect("lock");
        if guard.closed {
            return Err(SerialError::ConnectionClosed {
                path: guard.path.clone(),
                operation: SerialOperation::Read,
            });
        }
        if !guard.tx.is_empty() {
            let mut n = 0;
            while n < buf.len() {
                if let Some(b) = guard.tx.pop_front() {
                    buf[n] = b;
                    n += 1;
                } else {
                    break;
                }
            }
            return Ok(ReadOutcome::Bytes(n));
        }
        drop(guard);
        std::thread::sleep(timeout.min(Duration::from_millis(5)));
        Ok(ReadOutcome::Timeout)
    }

    fn write_all_and_flush(&mut self, bytes: &[u8]) -> Result<(), SerialError> {
        let mut guard = self.0.lock().expect("lock");
        guard.handle(bytes);
        Ok(())
    }

    fn poll_alive(&mut self) -> Result<(), SerialError> {
        Ok(())
    }

    fn close(&mut self) -> Result<(), SerialError> {
        self.0.lock().expect("lock").closed = true;
        Ok(())
    }
}

struct MockDriver {
    ports: HashMap<String, Arc<Mutex<MockFirmware>>>,
}

impl SerialDriver for MockDriver {
    fn list_ports(&self) -> Result<Vec<SerialPortInfo>, SerialError> {
        Ok(vec![
            SerialPortInfo {
                path: "/dev/tty.mock".to_owned(),
                manufacturer: Some("STMicroelectronics".to_owned()),
                serial_number: Some("ABC123".to_owned()),
                pnp_id: None,
                location_id: None,
                product_id: Some("5740".to_owned()),
                vendor_id: Some("0483".to_owned()),
            },
            SerialPortInfo {
                path: "/dev/tty.other".to_owned(),
                manufacturer: None,
                serial_number: None,
                pnp_id: None,
                location_id: None,
                product_id: Some("9999".to_owned()),
                vendor_id: Some("1234".to_owned()),
            },
        ])
    }

    fn open(&self, options: &SerialOpenOptions) -> Result<Box<dyn SerialPortIo>, SerialError> {
        let dev = self
            .ports
            .get(&options.path)
            .ok_or_else(|| SerialError::Open {
                path: options.path.clone(),
                message: "not found".to_owned(),
            })?;
        dev.lock().expect("lock").closed = false;
        Ok(Box::new(MockPort(Arc::clone(dev))))
    }
}

async fn post_mcp(app: &axum::Router, body: Value) -> (StatusCode, axum::http::HeaderMap, String) {
    let req = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .expect("req");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    (
        status,
        headers,
        String::from_utf8(bytes.to_vec()).expect("utf8"),
    )
}

async fn call_tool(app: &axum::Router, id: i64, name: &str, arguments: Value) -> (Value, bool) {
    let (status, _, text) = post_mcp(
        app,
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": name,
                "arguments": arguments
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let parsed: Value = serde_json::from_str(&text).expect("rpc json");
    let result = parsed.get("result").expect("tool result");
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let content_text = result["content"][0]["text"].as_str().expect("text content");
    let payload = serde_json::from_str(content_text)
        .unwrap_or_else(|_| Value::String(content_text.to_owned()));
    (payload, is_error)
}

#[tokio::test]
async fn health_mcp_tools_and_snapshot_samples_end_to_end() {
    let mut ports = HashMap::new();
    ports.insert(
        "/dev/tty.mock".to_owned(),
        Arc::new(Mutex::new(MockFirmware::new("/dev/tty.mock"))),
    );
    let driver = Arc::new(MockDriver { ports });
    let persistence = Persistence::open_in_memory().expect("db");
    let core = RuntimeCore::start(persistence, DeviceManager::new(driver))
        .await
        .expect("core");
    let app = build_router(core.clone(), "0.2.0-test");

    // 1. Health endpoint.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("health");
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.into_body().collect().await.expect("body").to_bytes();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("json"),
        json!({ "status": "ok" })
    );

    // 2. MCP initialize + initialized notification + tools/list.
    let (status, headers, init_text) = post_mcp(
        &app,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "0.0.0" }
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get("mcp-session-id").is_some());
    assert!(init_text.contains("\"0.2.0-test\""));
    assert!(init_text.contains("\"2025-06-18\""));

    let (notif_status, _, notif_body) = post_mcp(
        &app,
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await;
    assert_eq!(notif_status, StatusCode::ACCEPTED);
    assert!(notif_body.is_empty());

    let (_, _, list_text) = post_mcp(
        &app,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    let list_json: Value = serde_json::from_str(&list_text).expect("tools json");
    let tools = list_json["result"]["tools"]
        .as_array()
        .expect("tools array");
    assert_eq!(tools.len(), 25);
    assert!(tools.iter().all(|t| t["inputSchema"]["type"] == "object"));

    // 3. Port filtering + connect + reads.
    let (filtered_ports, is_err) =
        call_tool(&app, 3, "vscope_list_ports", json!({ "vendorId": "0483" })).await;
    assert!(!is_err);
    assert_eq!(filtered_ports.as_array().expect("ports").len(), 1);

    let (conn_res, is_err) = call_tool(
        &app,
        4,
        "vscope_connect_device",
        json!({ "path": "/dev/tty.mock" }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(conn_res, json!("ok"));

    let (active, is_err) = call_tool(&app, 5, "vscope_get_active_device", json!({})).await;
    assert!(!is_err);
    assert_eq!(active["deviceName"], "fake-scope");
    assert_eq!(active["connected"], true);

    let (rt, is_err) = call_tool(&app, 6, "vscope_read_rt_buffers", json!({})).await;
    assert!(!is_err);
    assert_eq!(rt["values"]["0"]["label"], "kp");
    assert_eq!(rt["values"]["0"]["value"], 1.5);

    let (frame, is_err) = call_tool(&app, 7, "vscope_read_frame", json!({})).await;
    assert!(!is_err);
    assert_eq!(frame["values"], json!([12.5, -3.25]));

    // 4. Write config, RT buffers, channel map while halted.
    let (_, is_err) = call_tool(
        &app,
        8,
        "vscope_write_config",
        json!({ "trigger": { "threshold": 1.0, "mode": "rising" } }),
    )
    .await;
    assert!(!is_err);

    let (_, is_err) = call_tool(
        &app,
        9,
        "vscope_write_rt_buffers",
        json!({ "values": { "1": 4.25 } }),
    )
    .await;
    assert!(!is_err);

    let (_, is_err) = call_tool(
        &app,
        10,
        "vscope_write_channel_map",
        json!({ "channels": { "1": 2 } }),
    )
    .await;
    assert!(!is_err);

    let (cmap, is_err) = call_tool(&app, 11, "vscope_read_channel_map", json!({})).await;
    assert!(!is_err);
    assert_eq!(cmap["channels"]["1"]["catalogIndex"], 2);
    assert_eq!(cmap["channels"]["1"]["catalogName"], "speed");

    // 5. Save snapshot -> list -> fetch binary samples over HTTP -> favorite -> delete.
    let (_, is_err) = call_tool(
        &app,
        12,
        "vscope_save_snapshot",
        json!({ "label": "bench-capture" }),
    )
    .await;
    assert!(!is_err);

    let (snaps, is_err) = call_tool(&app, 13, "vscope_list_snapshots", json!({})).await;
    assert!(!is_err);
    let snap_id = snaps[0]["id"].as_str().expect("snapshot id").to_owned();
    assert_eq!(snaps[0]["label"], "bench-capture");

    let sample_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/snapshots/{snap_id}/samples"))
                .body(Body::empty())
                .expect("sample req"),
        )
        .await
        .expect("sample resp");
    assert_eq!(sample_resp.status(), StatusCode::OK);
    assert_eq!(
        sample_resp
            .headers()
            .get("x-vscope-sample-format")
            .and_then(|v| v.to_str().ok()),
        Some("f32le-interleaved-v1")
    );
    let sample_bytes = sample_resp
        .into_body()
        .collect()
        .await
        .expect("bytes")
        .to_bytes();
    assert_eq!(sample_bytes.len(), 8 * 2 * 4);
    assert_eq!(
        f32::from_le_bytes(sample_bytes[8..12].try_into().expect("4b")),
        1.0
    );
    assert_eq!(
        f32::from_le_bytes(sample_bytes[12..16].try_into().expect("4b")),
        -1.0
    );

    let (_, is_err) = call_tool(
        &app,
        14,
        "vscope_set_snapshot_favorite",
        json!({ "id": snap_id, "favorite": true }),
    )
    .await;
    assert!(!is_err);

    // 6. Start device -> timing patch rejected by policy -> records activity -> clear recovers ready status.
    let (_, is_err) = call_tool(&app, 15, "vscope_run_device", json!({})).await;
    assert!(!is_err);

    let (_, is_err) = call_tool(
        &app,
        16,
        "vscope_write_config",
        json!({ "timing": { "totalDurationSeconds": 0.0032 } }),
    )
    .await;
    assert!(is_err);

    let (activity, _) = call_tool(&app, 17, "vscope_read_activity", json!({})).await;
    assert!(!activity.as_array().expect("activity").is_empty());
    let (app_state, _) = call_tool(&app, 18, "vscope_get_app", json!({})).await;
    assert_eq!(app_state["status"], "degraded");

    let (_, is_err) = call_tool(&app, 19, "vscope_clear_activity", json!({})).await;
    assert!(!is_err);
    let (app_state, _) = call_tool(&app, 20, "vscope_get_app", json!({})).await;
    assert_eq!(app_state["status"], "ready");

    // 7. Delete snapshot + disconnect + shutdown.
    let (_, is_err) = call_tool(&app, 21, "vscope_delete_snapshot", json!({ "id": snap_id })).await;
    assert!(!is_err);

    let (_, is_err) = call_tool(&app, 22, "vscope_disconnect_device", json!({})).await;
    assert!(!is_err);

    core.shutdown().await.expect("shutdown");
}

#[test]
fn device_setup_writes_embedded_firmware_files_and_guards_overwrite() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("vscope-setup-{nanos}"));
    std::fs::create_dir_all(&root).expect("mkdir");

    let written = write_device_setup(&root, false).expect("first write");
    assert!(written.join("vscope.c").exists());
    assert!(written.join("vscope.h").exists());
    assert!(written.join("guide.md").exists());

    assert!(write_device_setup(&root, false).is_err());
    assert!(write_device_setup(&root, true).is_ok());

    let _ = std::fs::remove_dir_all(&root);
}
