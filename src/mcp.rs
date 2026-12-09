use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::core::{CoreCommand, CoreError, DeviceControlCommand, RuntimeCore};
use crate::model::{PersistentId, SettingsPatch, TriggerMode};
use crate::protocol::{DeviceState, DeviceTiming, DeviceTrigger};

const SUPPORTED_PROTOCOLS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
const DEFAULT_PROTOCOL: &str = "2025-11-25";

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
}

impl JsonRpcResponse {
    fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    fn err(id: Value, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

pub enum McpOutcome {
    Notification,
    Initialize {
        response: JsonRpcResponse,
        session_id: String,
    },
    Response(JsonRpcResponse),
}

pub async fn handle_rpc(core: &RuntimeCore, version: &str, req: JsonRpcRequest) -> McpOutcome {
    if req.jsonrpc != "2.0" {
        return match req.id {
            Some(id) => McpOutcome::Response(JsonRpcResponse::err(
                id,
                -32600,
                "Invalid Request: jsonrpc must be \"2.0\"",
            )),
            None => McpOutcome::Notification,
        };
    }

    let Some(id) = req.id else {
        return McpOutcome::Notification;
    };

    match req.method.as_str() {
        "initialize" => {
            let requested = req
                .params
                .as_ref()
                .and_then(|p| p.get("protocolVersion"))
                .and_then(Value::as_str);
            let protocol_version = requested
                .filter(|v| SUPPORTED_PROTOCOLS.contains(v))
                .unwrap_or(DEFAULT_PROTOCOL);
            let session_id = uuid::Uuid::new_v4().to_string();
            let result = json!({
                "protocolVersion": protocol_version,
                "capabilities": {
                    "tools": {}
                },
                "serverInfo": {
                    "name": "vscope",
                    "version": version
                }
            });
            McpOutcome::Initialize {
                response: JsonRpcResponse::ok(id, result),
                session_id,
            }
        }
        "ping" => McpOutcome::Response(JsonRpcResponse::ok(id, json!({}))),
        "tools/list" => McpOutcome::Response(JsonRpcResponse::ok(
            id,
            json!({ "tools": tool_definitions() }),
        )),
        "tools/call" => {
            let Some(params) = req.params else {
                return McpOutcome::Response(JsonRpcResponse::err(
                    id,
                    -32602,
                    "Missing params for tools/call",
                ));
            };
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return McpOutcome::Response(JsonRpcResponse::err(id, -32602, "Missing tool name"));
            };
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));

            match call_tool(core, name, arguments).await {
                Ok(value) => {
                    let text = match value {
                        Value::String(s) => s,
                        other => {
                            serde_json::to_string(&other).unwrap_or_else(|_| "null".to_owned())
                        }
                    };
                    McpOutcome::Response(JsonRpcResponse::ok(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": text }],
                            "isError": false
                        }),
                    ))
                }
                Err(ToolError::UnknownTool(name)) => McpOutcome::Response(JsonRpcResponse::err(
                    id,
                    -32602,
                    format!("Unknown tool: {name}"),
                )),
                Err(ToolError::Failed(message)) => McpOutcome::Response(JsonRpcResponse::ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": message }],
                        "isError": true
                    }),
                )),
            }
        }
        other => McpOutcome::Response(JsonRpcResponse::err(
            id,
            -32601,
            format!("Method not found: {other}"),
        )),
    }
}

enum ToolError {
    UnknownTool(String),
    Failed(String),
}

impl From<CoreError> for ToolError {
    fn from(err: CoreError) -> Self {
        Self::Failed(err.to_string())
    }
}

fn tool_err(message: impl Into<String>) -> ToolError {
    ToolError::Failed(message.into())
}

async fn call_tool(core: &RuntimeCore, name: &str, args: Value) -> Result<Value, ToolError> {
    match name {
        "vscope_get_app" => Ok(to_json(core.app().as_ref())?),
        "vscope_read_activity" => Ok(to_json(&core.app().activity)?),
        "vscope_clear_activity" => {
            core.dispatch(CoreCommand::ClearActivity).await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_read_settings" => Ok(to_json(&core.app().settings)?),
        "vscope_patch_settings" => {
            let patch: SettingsPatch = from_json(args)?;
            core.dispatch(CoreCommand::PatchSettings(patch)).await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_list_ports" => {
            #[derive(Deserialize, Default)]
            #[serde(rename_all = "camelCase")]
            struct Filters {
                vendor_id: Option<String>,
                product_id: Option<String>,
            }
            let filters: Filters = from_json_or_default(args)?;
            let ports: Vec<_> = core
                .list_ports()
                .await?
                .into_iter()
                .filter(|p| {
                    filters
                        .vendor_id
                        .as_deref()
                        .is_none_or(|v| p.vendor_id.as_deref() == Some(v))
                        && filters
                            .product_id
                            .as_deref()
                            .is_none_or(|v| p.product_id.as_deref() == Some(v))
                })
                .collect();
            Ok(to_json(&ports)?)
        }
        "vscope_get_active_device" => {
            let value = match core.active_device() {
                Some(d) => json!({
                    "path": d.path,
                    "deviceName": d.device_name,
                    "connected": d.connected,
                    "info": d.info,
                    "error": d.error,
                }),
                None => Value::Null,
            };
            Ok(value)
        }
        "vscope_connect_device" => {
            #[derive(Deserialize)]
            struct Req {
                path: String,
            }
            let req: Req = from_json(args)?;
            if req.path.is_empty() {
                return Err(tool_err("path must not be empty"));
            }
            core.dispatch(CoreCommand::ConnectDevice {
                path: req.path,
                serial_config: None,
            })
            .await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_disconnect_device" => {
            core.dispatch(CoreCommand::DisconnectDevice).await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_get_device_status" => {
            let value = match core.device_status() {
                Some(s) => json!({
                    "state": state_str(s.state),
                    "snapshotValid": s.snapshot_valid,
                }),
                None => Value::Null,
            };
            Ok(value)
        }
        "vscope_run_device" => {
            core.dispatch(CoreCommand::DeviceControl(DeviceControlCommand::Run))
                .await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_stop_device" => {
            core.dispatch(CoreCommand::DeviceControl(DeviceControlCommand::Stop))
                .await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_trigger_device" => {
            core.dispatch(CoreCommand::DeviceControl(DeviceControlCommand::Trigger))
                .await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_read_config" => {
            let value = match core.device_config() {
                Some(cfg) => json!({
                    "timing": cfg.timing,
                    "trigger": cfg.trigger,
                }),
                None => Value::Null,
            };
            Ok(value)
        }
        "vscope_write_config" => {
            write_config(core, args).await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_read_rt_buffers" => {
            let (Some(cfg), Some(dev)) = (core.device_config(), core.active_device()) else {
                return Ok(Value::Null);
            };
            let mut values = Map::new();
            for (&index, &val) in &cfg.rt_values {
                let label = dev.rt_labels.get(usize::from(index)).cloned();
                values.insert(index.to_string(), json!({ "label": label, "value": val }));
            }
            Ok(json!({ "values": values }))
        }
        "vscope_write_rt_buffers" => {
            write_rt_buffers(core, args).await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_read_channel_catalog" => {
            let Some(dev) = core.active_device() else {
                return Ok(Value::Null);
            };
            let mut catalog = Map::new();
            for (index, variable) in dev.variables.iter().enumerate() {
                catalog.insert(index.to_string(), Value::String(variable.clone()));
            }
            Ok(json!({ "catalog": catalog }))
        }
        "vscope_read_channel_map" => {
            let (Some(cfg), Some(dev)) = (core.device_config(), core.active_device()) else {
                return Ok(Value::Null);
            };
            let mut channels = Map::new();
            for (channel, &catalog_index) in cfg.channel_map.iter().enumerate() {
                let catalog_name = dev.variables.get(usize::from(catalog_index)).cloned();
                channels.insert(
                    channel.to_string(),
                    json!({
                        "catalogIndex": catalog_index,
                        "catalogName": catalog_name,
                    }),
                );
            }
            Ok(json!({ "channels": channels }))
        }
        "vscope_write_channel_map" => {
            write_channel_map(core, args).await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_read_frame" => match core.last_frame().await {
            Some(values) => Ok(json!({ "values": values })),
            None => Ok(Value::Null),
        },
        "vscope_save_snapshot" => {
            #[derive(Deserialize, Default)]
            struct Req {
                label: Option<String>,
            }
            let req: Req = from_json_or_default(args)?;
            core.dispatch(CoreCommand::CaptureSnapshot { label: req.label })
                .await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_list_snapshots" => Ok(to_json(core.snapshots().as_ref())?),
        "vscope_delete_snapshot" => {
            #[derive(Deserialize)]
            struct Req {
                id: PersistentId,
            }
            let req: Req = from_json(args)?;
            core.dispatch(CoreCommand::DeleteSnapshot { id: req.id })
                .await?;
            Ok(Value::String("ok".to_owned()))
        }
        "vscope_set_snapshot_favorite" => {
            #[derive(Deserialize)]
            struct Req {
                id: PersistentId,
                favorite: bool,
            }
            let req: Req = from_json(args)?;
            core.dispatch(CoreCommand::SetSnapshotFavorite {
                id: req.id,
                favorite: req.favorite,
            })
            .await?;
            Ok(Value::String("ok".to_owned()))
        }
        other => Err(ToolError::UnknownTool(other.to_owned())),
    }
}

async fn write_config(core: &RuntimeCore, args: Value) -> Result<(), ToolError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TimingPatch {
        total_duration_seconds: Option<f64>,
        pre_trigger_seconds: Option<f64>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TriggerPatch {
        threshold: Option<f32>,
        channel: Option<u8>,
        mode: Option<TriggerMode>,
    }
    #[derive(Deserialize)]
    struct Req {
        timing: Option<TimingPatch>,
        trigger: Option<TriggerPatch>,
    }

    let req: Req = from_json(args)?;
    if req.timing.is_none() && req.trigger.is_none() {
        return Err(tool_err(
            "vscope_write_config: At least one of timing or trigger is required.",
        ));
    }

    let config = core.device_config().ok_or_else(|| {
        tool_err("vscope_write_config: No editable device configuration is available.")
    })?;

    let mut commands = Vec::new();

    if let Some(patch) = req.timing {
        let total_duration_seconds = patch
            .total_duration_seconds
            .or_else(|| config.timing.map(|t| t.total_duration_seconds))
            .ok_or_else(|| {
                tool_err(
                    "devices/setTiming: Timing patches must include totalDurationSeconds and preTriggerSeconds when no current timing is available.",
                )
            })?;
        let pre_trigger_seconds = patch
            .pre_trigger_seconds
            .or_else(|| config.timing.map(|t| t.pre_trigger_seconds))
            .ok_or_else(|| {
                tool_err(
                    "devices/setTiming: Timing patches must include totalDurationSeconds and preTriggerSeconds when no current timing is available.",
                )
            })?;
        let next = DeviceTiming {
            total_duration_seconds,
            pre_trigger_seconds,
        };
        if config.timing != Some(next) {
            commands.push(CoreCommand::DeviceControl(DeviceControlCommand::SetTiming(
                next,
            )));
        }
    }

    if let Some(patch) = req.trigger {
        let threshold = patch
            .threshold
            .or_else(|| config.trigger.map(|t| t.threshold))
            .ok_or_else(|| {
                tool_err(
                    "devices/setTrigger: Trigger patches must include threshold, channel, and mode when no current trigger is available.",
                )
            })?;
        let channel = patch
            .channel
            .or_else(|| config.trigger.map(|t| t.channel))
            .ok_or_else(|| {
                tool_err(
                    "devices/setTrigger: Trigger patches must include threshold, channel, and mode when no current trigger is available.",
                )
            })?;
        let mode = patch
            .mode
            .or_else(|| config.trigger.map(|t| t.mode))
            .ok_or_else(|| {
                tool_err(
                    "devices/setTrigger: Trigger patches must include threshold, channel, and mode when no current trigger is available.",
                )
            })?;
        let next = DeviceTrigger {
            threshold,
            channel,
            mode,
        };
        if config.trigger != Some(next) {
            commands.push(CoreCommand::DeviceControl(
                DeviceControlCommand::SetTrigger(next),
            ));
        }
    }

    if commands.is_empty() {
        return Err(tool_err(
            "vscope_write_config: Patch did not change device configuration.",
        ));
    }

    for cmd in commands {
        core.dispatch(cmd).await?;
    }
    Ok(())
}

async fn write_rt_buffers(core: &RuntimeCore, args: Value) -> Result<(), ToolError> {
    #[derive(Deserialize)]
    struct Req {
        values: BTreeMap<String, f32>,
    }

    let req: Req = from_json(args)?;
    if req.values.is_empty() {
        return Err(tool_err(
            "vscope_write_rt_buffers: values must contain at least one RT buffer assignment.",
        ));
    }

    let config = core.device_config().ok_or_else(|| {
        tool_err("vscope_write_rt_buffers: No editable device configuration is available.")
    })?;
    let device = core
        .active_device()
        .ok_or_else(|| tool_err("vscope_write_rt_buffers: No active device is available."))?;
    let rt_count = device
        .info
        .as_ref()
        .map_or(device.rt_labels.len(), |i| usize::from(i.rt_count));

    let mut commands = Vec::new();
    for (key, value) in req.values {
        if !value.is_finite() {
            return Err(tool_err(format!(
                "vscope_write_rt_buffers: RT buffer {key} value must be finite."
            )));
        }
        let index = parse_index_key("vscope_write_rt_buffers", &key, "RT buffer")?;
        if usize::from(index) >= rt_count {
            return Err(tool_err(format!(
                "vscope_write_rt_buffers: RT buffer index {index} is outside the active device RT buffer range."
            )));
        }
        if config.rt_values.get(&index) != Some(&value) {
            commands.push(CoreCommand::DeviceControl(
                DeviceControlCommand::SetRtValue { index, value },
            ));
        }
    }

    if commands.is_empty() {
        return Err(tool_err(
            "vscope_write_rt_buffers: RT buffer patch did not change device configuration.",
        ));
    }

    for cmd in commands {
        core.dispatch(cmd).await?;
    }
    Ok(())
}

async fn write_channel_map(core: &RuntimeCore, args: Value) -> Result<(), ToolError> {
    #[derive(Deserialize)]
    struct Req {
        channels: BTreeMap<String, u8>,
    }

    let req: Req = from_json(args)?;
    if req.channels.is_empty() {
        return Err(tool_err(
            "vscope_write_channel_map: channels must contain at least one channel assignment.",
        ));
    }

    let config = core.device_config().ok_or_else(|| {
        tool_err("vscope_write_channel_map: No editable device configuration is available.")
    })?;
    let device = core
        .active_device()
        .ok_or_else(|| tool_err("vscope_write_channel_map: No active device is available."))?;

    let mut commands = Vec::new();
    for (key, variable) in req.channels {
        let channel = parse_index_key("vscope_write_channel_map", &key, "channel")?;
        if usize::from(channel) >= config.channel_map.len() {
            return Err(tool_err(format!(
                "vscope_write_channel_map: Channel index {channel} is outside the active device channel range."
            )));
        }
        if usize::from(variable) >= device.variables.len() {
            return Err(tool_err(format!(
                "vscope_write_channel_map: Catalog index {variable} is outside the active device variable catalog range."
            )));
        }
        if config.channel_map.get(usize::from(channel)) != Some(&variable) {
            commands.push(CoreCommand::DeviceControl(
                DeviceControlCommand::SetChannelMap { channel, variable },
            ));
        }
    }

    if commands.is_empty() {
        return Err(tool_err(
            "vscope_write_channel_map: Channel map patch did not change device configuration.",
        ));
    }

    for cmd in commands {
        core.dispatch(cmd).await?;
    }
    Ok(())
}

fn parse_index_key(command: &str, key: &str, label: &str) -> Result<u8, ToolError> {
    let valid_digits = key == "0"
        || (!key.is_empty() && !key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
    if !valid_digits {
        return Err(tool_err(format!(
            "{command}: {label} index must be a non-negative integer string: {key}."
        )));
    }
    key.parse::<u8>().map_err(|_| {
        tool_err(format!(
            "{command}: {label} index {key} exceeds maximum range."
        ))
    })
}

fn state_str(state: DeviceState) -> &'static str {
    match state {
        DeviceState::Halted => "halted",
        DeviceState::Running => "running",
        DeviceState::Acquiring => "acquiring",
        DeviceState::Misconfigured => "misconfigured",
    }
}

fn to_json<T: Serialize>(value: &T) -> Result<Value, ToolError> {
    serde_json::to_value(value).map_err(|err| tool_err(err.to_string()))
}

fn from_json<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, ToolError> {
    serde_json::from_value(value).map_err(|err| tool_err(format!("Invalid arguments: {err}")))
}

fn from_json_or_default<T: for<'de> Deserialize<'de> + Default>(
    value: Value,
) -> Result<T, ToolError> {
    if value.is_null() {
        Ok(T::default())
    } else {
        from_json(value)
    }
}

fn empty_schema() -> Value {
    json!({ "type": "object", "properties": {}, "additionalProperties": false })
}

fn ro_annotations() -> Value {
    json!({
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
    })
}

fn tool(name: &str, description: &str, input_schema: Value, annotations: Option<Value>) -> Value {
    let mut obj = Map::new();
    obj.insert("name".to_owned(), Value::String(name.to_owned()));
    obj.insert(
        "description".to_owned(),
        Value::String(description.to_owned()),
    );
    obj.insert("inputSchema".to_owned(), input_schema);
    if let Some(ann) = annotations {
        obj.insert("annotations".to_owned(), ann);
    }
    Value::Object(obj)
}

fn tool_definitions() -> Vec<Value> {
    vec![
        tool(
            "vscope_get_app",
            "Read runtime app state, settings, activity, and lifecycle logs.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_read_activity",
            "Read recent runtime warnings and errors, newest first.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_clear_activity",
            "Clear all runtime warnings and errors.",
            empty_schema(),
            Some(json!({
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            })),
        ),
        tool(
            "vscope_read_settings",
            "Read persisted runtime settings.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_patch_settings",
            "Patch persisted runtime settings. Network port changes apply after restart.",
            json!({
                "type": "object",
                "properties": {
                    "theme": { "type": "string", "enum": ["system", "light", "dark"] },
                    "lastDevicePath": { "type": ["string", "null"] },
                    "defaultSerialConfig": { "type": "object" },
                    "polling": { "type": "object" },
                    "snapshots": { "type": "object" },
                    "liveView": { "type": "object" },
                    "network": { "type": "object" }
                }
            }),
            None,
        ),
        tool(
            "vscope_list_ports",
            "List available serial ports.",
            json!({
                "type": "object",
                "properties": {
                    "vendorId": { "type": "string" },
                    "productId": { "type": "string" }
                }
            }),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_get_active_device",
            "Read active device identity.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_connect_device",
            "Connect to a vscope device.",
            json!({
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "minLength": 1 }
                }
            }),
            None,
        ),
        tool(
            "vscope_disconnect_device",
            "Disconnect the active vscope device.",
            empty_schema(),
            None,
        ),
        tool(
            "vscope_get_device_status",
            "Read the latest onboard device state and snapshot readiness.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_run_device",
            "Start the active vscope device.",
            empty_schema(),
            None,
        ),
        tool(
            "vscope_stop_device",
            "Stop the active vscope device.",
            empty_schema(),
            None,
        ),
        tool(
            "vscope_trigger_device",
            "Trigger the active vscope device.",
            empty_schema(),
            None,
        ),
        tool(
            "vscope_read_config",
            "Read editable timing and trigger configuration.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_write_config",
            "Patch timing while halted, or patch trigger configuration while halted or running.",
            json!({
                "type": "object",
                "properties": {
                    "timing": {
                        "type": "object",
                        "properties": {
                            "totalDurationSeconds": { "type": "number" },
                            "preTriggerSeconds": { "type": "number" }
                        }
                    },
                    "trigger": {
                        "type": "object",
                        "properties": {
                            "threshold": { "type": "number" },
                            "channel": { "type": "integer", "minimum": 0 },
                            "mode": { "type": "string", "enum": ["disabled", "rising", "falling", "both"] }
                        }
                    }
                }
            }),
            None,
        ),
        tool(
            "vscope_read_rt_buffers",
            "Read RT buffer values keyed by RT buffer index.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_write_rt_buffers",
            "Patch RT buffer values by numeric RT buffer index while connected.",
            json!({
                "type": "object",
                "required": ["values"],
                "properties": {
                    "values": {
                        "type": "object",
                        "additionalProperties": { "type": "number" }
                    }
                }
            }),
            None,
        ),
        tool(
            "vscope_read_channel_catalog",
            "Read the active device variable catalog keyed by catalog index.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_read_channel_map",
            "Read channel-to-catalog assignments keyed by channel index.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_write_channel_map",
            "Patch channel-to-catalog assignments by channel index while halted.",
            json!({
                "type": "object",
                "required": ["channels"],
                "properties": {
                    "channels": {
                        "type": "object",
                        "additionalProperties": { "type": "integer", "minimum": 0 }
                    }
                }
            }),
            None,
        ),
        tool(
            "vscope_read_frame",
            "Read the latest live frame values.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_save_snapshot",
            "Save a ready vscope snapshot.",
            json!({
                "type": "object",
                "properties": {
                    "label": { "type": "string" }
                }
            }),
            None,
        ),
        tool(
            "vscope_list_snapshots",
            "List saved snapshot metadata.",
            empty_schema(),
            Some(ro_annotations()),
        ),
        tool(
            "vscope_delete_snapshot",
            "Delete a saved snapshot and its samples.",
            json!({
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string", "minLength": 1 }
                }
            }),
            Some(json!({
                "readOnlyHint": false,
                "destructiveHint": true,
                "idempotentHint": true,
                "openWorldHint": false
            })),
        ),
        tool(
            "vscope_set_snapshot_favorite",
            "Set whether a saved snapshot is retained as a favorite.",
            json!({
                "type": "object",
                "required": ["id", "favorite"],
                "properties": {
                    "id": { "type": "string", "minLength": 1 },
                    "favorite": { "type": "boolean" }
                }
            }),
            Some(json!({
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            })),
        ),
    ]
}
