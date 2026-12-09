use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::model::TriggerMode;

pub const VSCOPE_SYNC_BYTE: u8 = 0xc8;
pub const VSCOPE_MAX_PAYLOAD: usize = 252;
pub const VSCOPE_FRAME_TIMEOUT_MICROS: u64 = 100_000;
pub const VSCOPE_FRAME_TIMEOUT_MILLIS: u64 = VSCOPE_FRAME_TIMEOUT_MICROS / 1_000;

pub const STATUS_FLAG_SNAPSHOT_VALID: u8 = 1 << 0;
pub const STATUS_FLAG_REQUEST_PENDING: u8 = 1 << 1;
pub const STATUS_FLAG_TRIGGER_ENABLED: u8 = 1 << 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum Endianness {
    Little = 0,
    Big = 1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum DeviceState {
    Halted = 0,
    Running = 1,
    Acquiring = 2,
    Misconfigured = 3,
}

impl TryFrom<u8> for DeviceState {
    type Error = CodecError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::Halted),
            1 => Ok(Self::Running),
            2 => Ok(Self::Acquiring),
            3 => Ok(Self::Misconfigured),
            _ => Err(CodecError::InvalidValue(format!("Unknown state {value}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum WireTriggerMode {
    Disabled = 0,
    Rising = 1,
    Falling = 2,
    Both = 3,
}

impl From<TriggerMode> for WireTriggerMode {
    fn from(mode: TriggerMode) -> Self {
        match mode {
            TriggerMode::Disabled => Self::Disabled,
            TriggerMode::Rising => Self::Rising,
            TriggerMode::Falling => Self::Falling,
            TriggerMode::Both => Self::Both,
        }
    }
}

impl From<WireTriggerMode> for TriggerMode {
    fn from(mode: WireTriggerMode) -> Self {
        match mode {
            WireTriggerMode::Disabled => Self::Disabled,
            WireTriggerMode::Rising => Self::Rising,
            WireTriggerMode::Falling => Self::Falling,
            WireTriggerMode::Both => Self::Both,
        }
    }
}

impl TryFrom<u8> for WireTriggerMode {
    type Error = CodecError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::Disabled),
            1 => Ok(Self::Rising),
            2 => Ok(Self::Falling),
            3 => Ok(Self::Both),
            _ => Err(CodecError::InvalidValue(format!(
                "Invalid trigger mode {value}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum FirmwareStatus {
    BadLen = 1,
    BadParam = 2,
    Range = 4,
    NotReady = 5,
}

impl FirmwareStatus {
    pub fn decode_with_name(raw: Option<u8>) -> (Self, &'static str) {
        match raw {
            Some(1) => (Self::BadLen, "BAD_LEN"),
            Some(2) => (Self::BadParam, "BAD_PARAM"),
            Some(4) => (Self::Range, "RANGE"),
            Some(5) => (Self::NotReady, "NOT_READY"),
            _ => (Self::BadParam, "UNKNOWN"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum MessageType {
    GetInfo = 0x01,
    GetTiming = 0x02,
    SetTiming = 0x03,
    GetStatus = 0x04,
    SetState = 0x05,
    GetFrame = 0x07,
    GetSnapshotHeader = 0x08,
    GetSnapshotData = 0x09,
    GetVarList = 0x0a,
    GetChannelMap = 0x0b,
    SetChannelMap = 0x0c,
    GetRtLabels = 0x0d,
    GetRtBuffer = 0x0e,
    SetRtBuffer = 0x0f,
    GetTrigger = 0x10,
    SetTrigger = 0x11,
    Error = 0xff,
}

impl TryFrom<u8> for MessageType {
    type Error = u8;

    fn try_from(value: u8) -> Result<Self, u8> {
        match value {
            0x01 => Ok(Self::GetInfo),
            0x02 => Ok(Self::GetTiming),
            0x03 => Ok(Self::SetTiming),
            0x04 => Ok(Self::GetStatus),
            0x05 => Ok(Self::SetState),
            0x07 => Ok(Self::GetFrame),
            0x08 => Ok(Self::GetSnapshotHeader),
            0x09 => Ok(Self::GetSnapshotData),
            0x0a => Ok(Self::GetVarList),
            0x0b => Ok(Self::GetChannelMap),
            0x0c => Ok(Self::SetChannelMap),
            0x0d => Ok(Self::GetRtLabels),
            0x0e => Ok(Self::GetRtBuffer),
            0x0f => Ok(Self::SetRtBuffer),
            0x10 => Ok(Self::GetTrigger),
            0x11 => Ok(Self::SetTrigger),
            0xff => Ok(Self::Error),
            other => Err(other),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub msg_type: MessageType,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseEvent {
    Frame(Frame),
    InvalidFrame(FrameParseError),
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("frame encode error: {reason}")]
pub struct FrameEncodeError {
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("frame parse error: {reason}")]
pub struct FrameParseError {
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CodecError {
    #[error("{0}")]
    Bounds(String),
    #[error("{0}")]
    InvalidValue(String),
}

const CRC8_TABLE: [u8; 256] = [
    0x00, 0xd5, 0x7f, 0xaa, 0xfe, 0x2b, 0x81, 0x54, 0x29, 0xfc, 0x56, 0x83, 0xd7, 0x02, 0xa8, 0x7d,
    0x52, 0x87, 0x2d, 0xf8, 0xac, 0x79, 0xd3, 0x06, 0x7b, 0xae, 0x04, 0xd1, 0x85, 0x50, 0xfa, 0x2f,
    0xa4, 0x71, 0xdb, 0x0e, 0x5a, 0x8f, 0x25, 0xf0, 0x8d, 0x58, 0xf2, 0x27, 0x73, 0xa6, 0x0c, 0xd9,
    0xf6, 0x23, 0x89, 0x5c, 0x08, 0xdd, 0x77, 0xa2, 0xdf, 0x0a, 0xa0, 0x75, 0x21, 0xf4, 0x5e, 0x8b,
    0x9d, 0x48, 0xe2, 0x37, 0x63, 0xb6, 0x1c, 0xc9, 0xb4, 0x61, 0xcb, 0x1e, 0x4a, 0x9f, 0x35, 0xe0,
    0xcf, 0x1a, 0xb0, 0x65, 0x31, 0xe4, 0x4e, 0x9b, 0xe6, 0x33, 0x99, 0x4c, 0x18, 0xcd, 0x67, 0xb2,
    0x39, 0xec, 0x46, 0x93, 0xc7, 0x12, 0xb8, 0x6d, 0x10, 0xc5, 0x6f, 0xba, 0xee, 0x3b, 0x91, 0x44,
    0x6b, 0xbe, 0x14, 0xc1, 0x95, 0x40, 0xea, 0x3f, 0x42, 0x97, 0x3d, 0xe8, 0xbc, 0x69, 0xc3, 0x16,
    0xef, 0x3a, 0x90, 0x45, 0x11, 0xc4, 0x6e, 0xbb, 0xc6, 0x13, 0xb9, 0x6c, 0x38, 0xed, 0x47, 0x92,
    0xbd, 0x68, 0xc2, 0x17, 0x43, 0x96, 0x3c, 0xe9, 0x94, 0x41, 0xeb, 0x3e, 0x6a, 0xbf, 0x15, 0xc0,
    0x4b, 0x9e, 0x34, 0xe1, 0xb5, 0x60, 0xca, 0x1f, 0x62, 0xb7, 0x1d, 0xc8, 0x9c, 0x49, 0xe3, 0x36,
    0x19, 0xcc, 0x66, 0xb3, 0xe7, 0x32, 0x98, 0x4d, 0x30, 0xe5, 0x4f, 0x9a, 0xce, 0x1b, 0xb1, 0x64,
    0x72, 0xa7, 0x0d, 0xd8, 0x8c, 0x59, 0xf3, 0x26, 0x5b, 0x8e, 0x24, 0xf1, 0xa5, 0x70, 0xda, 0x0f,
    0x20, 0xf5, 0x5f, 0x8a, 0xde, 0x0b, 0xa1, 0x74, 0x09, 0xdc, 0x76, 0xa3, 0xf7, 0x22, 0x88, 0x5d,
    0xd6, 0x03, 0xa9, 0x7c, 0x28, 0xfd, 0x57, 0x82, 0xff, 0x2a, 0x80, 0x55, 0x01, 0xd4, 0x7e, 0xab,
    0x84, 0x51, 0xfb, 0x2e, 0x7a, 0xaf, 0x05, 0xd0, 0xad, 0x78, 0xd2, 0x07, 0x53, 0x86, 0x2c, 0xf9,
];

pub fn crc8(bytes: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &byte in bytes {
        crc = CRC8_TABLE[usize::from(crc ^ byte)];
    }
    crc
}

pub fn encode_frame(msg_type: MessageType, payload: &[u8]) -> Result<Vec<u8>, FrameEncodeError> {
    if payload.len() > VSCOPE_MAX_PAYLOAD {
        return Err(FrameEncodeError {
            reason: format!("Payload exceeds {VSCOPE_MAX_PAYLOAD} bytes"),
        });
    }

    let mut output = Vec::with_capacity(payload.len() + 4);
    output.push(VSCOPE_SYNC_BYTE);
    output.push((payload.len() + 2) as u8);
    output.push(msg_type as u8);
    output.extend_from_slice(payload);
    let checksum = crc8(&output[2..]);
    output.push(checksum);
    Ok(output)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParserState {
    Idle,
    Len,
    Data,
}

#[derive(Debug)]
pub struct FrameParser {
    state: ParserState,
    expected_length: usize,
    index: usize,
    buffer: [u8; VSCOPE_MAX_PAYLOAD + 2],
    frame_timeout_millis: u64,
    last_byte_millis: u64,
}

impl Default for FrameParser {
    fn default() -> Self {
        Self::new(VSCOPE_FRAME_TIMEOUT_MILLIS)
    }
}

impl FrameParser {
    pub fn new(frame_timeout_millis: u64) -> Self {
        Self {
            state: ParserState::Idle,
            expected_length: 0,
            index: 0,
            buffer: [0u8; VSCOPE_MAX_PAYLOAD + 2],
            frame_timeout_millis,
            last_byte_millis: 0,
        }
    }

    pub fn push(&mut self, bytes: &[u8], now_millis: u64) -> Vec<Frame> {
        self.push_events(bytes, now_millis)
            .into_iter()
            .filter_map(|event| match event {
                ParseEvent::Frame(frame) => Some(frame),
                ParseEvent::InvalidFrame(_) => None,
            })
            .collect()
    }

    pub fn push_events(&mut self, bytes: &[u8], now_millis: u64) -> Vec<ParseEvent> {
        let mut events = Vec::new();

        if self.state != ParserState::Idle
            && now_millis.saturating_sub(self.last_byte_millis) > self.frame_timeout_millis
        {
            self.reset();
        }

        for &byte in bytes {
            match self.state {
                ParserState::Idle => {
                    if byte == VSCOPE_SYNC_BYTE {
                        self.state = ParserState::Len;
                        self.last_byte_millis = now_millis;
                    }
                }
                ParserState::Len => {
                    let expected = usize::from(byte);
                    if !(2..=VSCOPE_MAX_PAYLOAD + 2).contains(&expected) {
                        events.push(ParseEvent::InvalidFrame(FrameParseError {
                            reason: format!("Invalid frame length {expected}"),
                        }));
                        self.reset();
                        continue;
                    }
                    self.expected_length = expected;
                    self.index = 0;
                    self.state = ParserState::Data;
                    self.last_byte_millis = now_millis;
                }
                ParserState::Data => {
                    self.buffer[self.index] = byte;
                    self.index += 1;
                    self.last_byte_millis = now_millis;

                    if self.index < self.expected_length {
                        continue;
                    }

                    let data = &self.buffer[..self.expected_length];
                    let expected_crc = data[self.expected_length - 1];
                    let actual_crc = crc8(&data[..self.expected_length - 1]);
                    let raw_type = data[0];

                    if expected_crc == actual_crc {
                        match MessageType::try_from(raw_type) {
                            Ok(msg_type) => {
                                events.push(ParseEvent::Frame(Frame {
                                    msg_type,
                                    payload: data[1..self.expected_length - 1].to_vec(),
                                }));
                            }
                            Err(unknown) => {
                                events.push(ParseEvent::InvalidFrame(FrameParseError {
                                    reason: format!("Unknown message type {unknown}"),
                                }));
                            }
                        }
                    } else {
                        events.push(ParseEvent::InvalidFrame(FrameParseError {
                            reason: format!(
                                "CRC mismatch: expected {expected_crc}, got {actual_crc}"
                            ),
                        }));
                    }

                    self.reset();
                }
            }
        }

        events
    }

    pub fn reset(&mut self) {
        self.state = ParserState::Idle;
        self.expected_length = 0;
        self.index = 0;
        self.last_byte_millis = 0;
    }
}

pub struct ByteReader<'a> {
    bytes: &'a [u8],
    endianness: Endianness,
    offset: usize,
}

impl<'a> ByteReader<'a> {
    pub fn new(bytes: &'a [u8], endianness: Endianness) -> Self {
        Self {
            bytes,
            endianness,
            offset: 0,
        }
    }

    pub fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.offset)
    }

    fn take(&mut self, length: usize, what: &str) -> Result<&'a [u8], CodecError> {
        if length > self.remaining() {
            return Err(CodecError::Bounds(format!(
                "ByteReader: need {length} byte(s) for {what} at offset {}, {} remaining",
                self.offset,
                self.remaining()
            )));
        }
        let slice = &self.bytes[self.offset..self.offset + length];
        self.offset += length;
        Ok(slice)
    }

    pub fn u8(&mut self) -> Result<u8, CodecError> {
        let slice = self.take(1, "u8")?;
        Ok(slice[0])
    }

    pub fn u16(&mut self) -> Result<u16, CodecError> {
        let slice = self.take(2, "u16")?;
        let arr = [slice[0], slice[1]];
        Ok(match self.endianness {
            Endianness::Little => u16::from_le_bytes(arr),
            Endianness::Big => u16::from_be_bytes(arr),
        })
    }

    pub fn u32(&mut self) -> Result<u32, CodecError> {
        let slice = self.take(4, "u32")?;
        let arr = [slice[0], slice[1], slice[2], slice[3]];
        Ok(match self.endianness {
            Endianness::Little => u32::from_le_bytes(arr),
            Endianness::Big => u32::from_be_bytes(arr),
        })
    }

    pub fn f32(&mut self) -> Result<f32, CodecError> {
        let slice = self.take(4, "f32")?;
        let arr = [slice[0], slice[1], slice[2], slice[3]];
        Ok(match self.endianness {
            Endianness::Little => f32::from_le_bytes(arr),
            Endianness::Big => f32::from_be_bytes(arr),
        })
    }

    pub fn fixed_string(&mut self, length: usize) -> Result<String, CodecError> {
        let raw = self.take(length, "fixedString")?;
        let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
        Ok(String::from_utf8_lossy(&raw[..end]).into_owned())
    }

    pub fn u8_vec(&mut self, length: usize) -> Result<Vec<u8>, CodecError> {
        Ok(self.take(length, "u8Array")?.to_vec())
    }

    pub fn f32_vec(&mut self, count: usize) -> Result<Vec<f32>, CodecError> {
        let byte_len = count
            .checked_mul(size_of::<f32>())
            .ok_or_else(|| CodecError::Bounds("ByteReader: f32Array length overflow".to_owned()))?;
        let slice = self.take(byte_len, "f32Array")?;
        let mut out = Vec::with_capacity(count);
        for &arr in slice.as_chunks::<4>().0 {
            out.push(match self.endianness {
                Endianness::Little => f32::from_le_bytes(arr),
                Endianness::Big => f32::from_be_bytes(arr),
            });
        }
        Ok(out)
    }

    pub fn skip(&mut self, length: usize) -> Result<(), CodecError> {
        let _ = self.take(length, "skip")?;
        Ok(())
    }

    pub fn peek_u8(&self, offset: usize) -> Result<u8, CodecError> {
        self.bytes.get(offset).copied().ok_or_else(|| {
            CodecError::Bounds(format!(
                "ByteReader: peekU8 offset {offset} out of range (length {})",
                self.bytes.len()
            ))
        })
    }

    pub fn end(&self) -> Result<(), CodecError> {
        if self.remaining() != 0 {
            return Err(CodecError::Bounds(format!(
                "ByteReader: {} byte(s) left unconsumed",
                self.remaining()
            )));
        }
        Ok(())
    }
}

pub struct ByteWriter {
    bytes: Vec<u8>,
    endianness: Endianness,
    expected_len: usize,
}

impl ByteWriter {
    pub fn with_exact_len(length: usize, endianness: Endianness) -> Self {
        Self {
            bytes: Vec::with_capacity(length),
            endianness,
            expected_len: length,
        }
    }

    pub fn u8(&mut self, value: u8) -> &mut Self {
        self.bytes.push(value);
        self
    }

    pub fn u16(&mut self, value: u16) -> &mut Self {
        let encoded = match self.endianness {
            Endianness::Little => value.to_le_bytes(),
            Endianness::Big => value.to_be_bytes(),
        };
        self.bytes.extend_from_slice(&encoded);
        self
    }

    pub fn u32(&mut self, value: u32) -> &mut Self {
        let encoded = match self.endianness {
            Endianness::Little => value.to_le_bytes(),
            Endianness::Big => value.to_be_bytes(),
        };
        self.bytes.extend_from_slice(&encoded);
        self
    }

    pub fn f32(&mut self, value: f32) -> &mut Self {
        let encoded = match self.endianness {
            Endianness::Little => value.to_le_bytes(),
            Endianness::Big => value.to_be_bytes(),
        };
        self.bytes.extend_from_slice(&encoded);
        self
    }

    pub fn fixed_string(&mut self, value: &str, length: usize) -> &mut Self {
        let src = value.as_bytes();
        let copy_len = src.len().min(length);
        self.bytes.extend_from_slice(&src[..copy_len]);
        self.bytes.resize(self.bytes.len() + (length - copy_len), 0);
        self
    }

    pub fn finish(self) -> Result<Vec<u8>, CodecError> {
        if self.bytes.len() != self.expected_len {
            return Err(CodecError::Bounds(format!(
                "ByteWriter: expected {} byte(s), wrote {}",
                self.expected_len,
                self.bytes.len()
            )));
        }
        Ok(self.bytes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub channel_count: u8,
    pub buffer_size: u16,
    pub isr_khz: u16,
    pub variable_count: u8,
    pub rt_count: u8,
    pub name_length: u8,
    pub endianness: Endianness,
    pub device_name: String,
}

impl DeviceInfo {
    pub fn base_sample_rate_hz(&self) -> f64 {
        f64::from(self.isr_khz) * 1_000.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceTiming {
    pub total_duration_seconds: f64,
    pub pre_trigger_seconds: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceTrigger {
    pub threshold: f32,
    pub channel: u8,
    pub mode: TriggerMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlStatus {
    pub state: DeviceState,
    pub snapshot_valid: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotHeader {
    pub channel_map: Vec<u8>,
    pub sample_rate_hz: f64,
    pub total_duration_seconds: f64,
    pub pre_trigger_seconds: f64,
    pub trigger: DeviceTrigger,
    pub rt_values: Vec<f32>,
    pub channel_count: u8,
    pub sample_count: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticMetadata {
    pub info: DeviceInfo,
    pub variables: Vec<String>,
    pub rt_labels: Vec<String>,
    pub channel_map: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NamesPage {
    pub total: u8,
    pub page_start: u8,
    pub count: u8,
    pub names: Vec<String>,
}

pub fn decode_info(payload: &[u8]) -> Result<DeviceInfo, CodecError> {
    let endianness =
        if ByteReader::new(payload, Endianness::Little).peek_u8(9)? == Endianness::Big as u8 {
            Endianness::Big
        } else {
            Endianness::Little
        };
    let mut reader = ByteReader::new(payload, endianness);
    let channel_count = reader.u8()?;
    let buffer_size = reader.u16()?;
    let isr_khz = reader.u16()?;
    let variable_count = reader.u8()?;
    let rt_count = reader.u8()?;
    let _reserved = reader.u8()?;
    let name_length = reader.u8()?;
    reader.skip(1)?; // endianness byte already resolved via peek
    let device_name = reader.fixed_string(16)?;
    reader.end()?;

    Ok(DeviceInfo {
        channel_count,
        buffer_size,
        isr_khz,
        variable_count,
        rt_count,
        name_length,
        endianness,
        device_name,
    })
}

pub fn decode_status(endianness: Endianness, payload: &[u8]) -> Result<ControlStatus, CodecError> {
    let mut reader = ByteReader::new(payload, endianness);
    let state = DeviceState::try_from(reader.u8()?)?;
    let requested_raw = reader.u8()?;
    match DeviceState::try_from(requested_raw) {
        Ok(DeviceState::Halted | DeviceState::Running | DeviceState::Acquiring) => {}
        _ => {
            return Err(CodecError::InvalidValue(format!(
                "Unknown requested state {requested_raw}"
            )));
        }
    }
    let flags = reader.u8()?;
    reader.end()?;
    Ok(ControlStatus {
        state,
        snapshot_valid: (flags & STATUS_FLAG_SNAPSHOT_VALID) != 0,
    })
}

pub fn decode_timing_values(info: &DeviceInfo, divider: u32, pre_trig: u32) -> DeviceTiming {
    let sample_rate_hz = info.base_sample_rate_hz();
    DeviceTiming {
        total_duration_seconds: (f64::from(info.buffer_size) * f64::from(divider)) / sample_rate_hz,
        pre_trigger_seconds: (f64::from(pre_trig) * f64::from(divider)) / sample_rate_hz,
    }
}

pub fn decode_timing_response(
    info: &DeviceInfo,
    payload: &[u8],
) -> Result<DeviceTiming, CodecError> {
    let mut reader = ByteReader::new(payload, info.endianness);
    let divider = reader.u32()?;
    let pre_trig = reader.u32()?;
    reader.end()?;
    Ok(decode_timing_values(info, divider, pre_trig))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FirmwareTiming {
    pub divider: u32,
    pub pre_trig: u32,
}

pub fn encode_timing_values(
    info: &DeviceInfo,
    timing: &DeviceTiming,
) -> Result<FirmwareTiming, CodecError> {
    if info.buffer_size == 0 || info.isr_khz == 0 {
        return Err(CodecError::InvalidValue(
            "device info must have positive bufferSize and isrKHz".to_owned(),
        ));
    }

    let sample_rate_hz = info.base_sample_rate_hz();
    if !timing.total_duration_seconds.is_finite() || timing.total_duration_seconds <= 0.0 {
        return Err(CodecError::InvalidValue(
            "totalDurationSeconds must be a positive finite number".to_owned(),
        ));
    }

    let buffer_size = f64::from(info.buffer_size);
    let min_duration = buffer_size / sample_rate_hz;
    let max_duration = (buffer_size * f64::from(u32::MAX)) / sample_rate_hz;
    if timing.total_duration_seconds < min_duration || timing.total_duration_seconds > max_duration
    {
        return Err(CodecError::InvalidValue(format!(
            "totalDurationSeconds must be between {min_duration} and {max_duration}"
        )));
    }

    let total_samples = (timing.total_duration_seconds * sample_rate_hz).round();
    let divider_f = (total_samples / buffer_size).round();
    if !divider_f.is_finite() || divider_f < 1.0 || divider_f > f64::from(u32::MAX) {
        return Err(CodecError::InvalidValue(
            "totalDurationSeconds maps outside the firmware divider range".to_owned(),
        ));
    }
    let divider = divider_f as u32;

    let max_pre_trigger = (buffer_size * f64::from(divider)) / sample_rate_hz;
    if !timing.pre_trigger_seconds.is_finite() || timing.pre_trigger_seconds < 0.0 {
        return Err(CodecError::InvalidValue(
            "preTriggerSeconds must be a non-negative finite number".to_owned(),
        ));
    }
    if timing.pre_trigger_seconds > max_pre_trigger {
        return Err(CodecError::InvalidValue(format!(
            "preTriggerSeconds must be between 0 and {max_pre_trigger}"
        )));
    }

    let pre_trig_f = ((timing.pre_trigger_seconds * sample_rate_hz) / f64::from(divider)).round();
    if !pre_trig_f.is_finite() || pre_trig_f < 0.0 || pre_trig_f > buffer_size {
        return Err(CodecError::InvalidValue(format!(
            "preTriggerSeconds maps above {} samples",
            info.buffer_size
        )));
    }
    let pre_trig = pre_trig_f as u32;

    Ok(FirmwareTiming { divider, pre_trig })
}

pub fn encode_set_timing_payload(
    info: &DeviceInfo,
    timing: &DeviceTiming,
) -> Result<Vec<u8>, CodecError> {
    let encoded = encode_timing_values(info, timing)?;
    let mut writer = ByteWriter::with_exact_len(8, info.endianness);
    writer.u32(encoded.divider).u32(encoded.pre_trig);
    writer.finish()
}

pub fn decode_frame(info: &DeviceInfo, payload: &[u8]) -> Result<Vec<f32>, CodecError> {
    let mut reader = ByteReader::new(payload, info.endianness);
    let values = reader.f32_vec(usize::from(info.channel_count))?;
    reader.end()?;
    Ok(values)
}

pub fn decode_trigger(endianness: Endianness, payload: &[u8]) -> Result<DeviceTrigger, CodecError> {
    let mut reader = ByteReader::new(payload, endianness);
    let threshold = reader.f32()?;
    let channel = reader.u8()?;
    let mode = TriggerMode::from(WireTriggerMode::try_from(reader.u8()?)?);
    reader.end()?;
    Ok(DeviceTrigger {
        threshold,
        channel,
        mode,
    })
}

pub fn encode_set_trigger_payload(
    info: &DeviceInfo,
    trigger: &DeviceTrigger,
) -> Result<Vec<u8>, CodecError> {
    if !trigger.threshold.is_finite() {
        return Err(CodecError::InvalidValue(
            "threshold must be finite".to_owned(),
        ));
    }
    if trigger.channel >= info.channel_count {
        return Err(CodecError::InvalidValue(format!(
            "channel must be between 0 and {}",
            info.channel_count.saturating_sub(1)
        )));
    }
    let mut writer = ByteWriter::with_exact_len(6, info.endianness);
    writer
        .f32(trigger.threshold)
        .u8(trigger.channel)
        .u8(WireTriggerMode::from(trigger.mode) as u8);
    writer.finish()
}

pub fn decode_snapshot_header(
    info: &DeviceInfo,
    payload: &[u8],
) -> Result<SnapshotHeader, CodecError> {
    let mut reader = ByteReader::new(payload, info.endianness);
    let channel_map = reader.u8_vec(usize::from(info.channel_count))?;
    let divider = reader.u32()?;
    let pre_trig = reader.u32()?;
    let timing = decode_timing_values(info, divider, pre_trig);
    let threshold = reader.f32()?;
    let channel = reader.u8()?;
    let mode = TriggerMode::from(WireTriggerMode::try_from(reader.u8()?)?);
    let rt_values = reader.f32_vec(usize::from(info.rt_count))?;
    reader.end()?;

    Ok(SnapshotHeader {
        channel_map,
        sample_rate_hz: if divider == 0 {
            0.0
        } else {
            info.base_sample_rate_hz() / f64::from(divider)
        },
        total_duration_seconds: timing.total_duration_seconds,
        pre_trigger_seconds: timing.pre_trigger_seconds,
        trigger: DeviceTrigger {
            threshold,
            channel,
            mode,
        },
        rt_values,
        channel_count: info.channel_count,
        sample_count: info.buffer_size,
    })
}

pub fn snapshot_chunk_samples(channel_count: u8) -> usize {
    if channel_count == 0 {
        return 0;
    }
    VSCOPE_MAX_PAYLOAD / (usize::from(channel_count) * size_of::<f32>())
}

pub fn encode_snapshot_data_request(
    endianness: Endianness,
    channel_count: u8,
    start_sample: u16,
    count: u8,
) -> Result<Vec<u8>, CodecError> {
    let max_samples = snapshot_chunk_samples(channel_count);
    if count == 0 || usize::from(count) > max_samples {
        return Err(CodecError::InvalidValue(format!(
            "count must be between 1 and {max_samples}"
        )));
    }
    let mut writer = ByteWriter::with_exact_len(3, endianness);
    writer.u16(start_sample).u8(count);
    writer.finish()
}

/// Converts a raw `f32` buffer from device endianness into canonical little-endian `f32le` bytes.
pub fn normalize_f32_le_bytes(
    endianness: Endianness,
    payload: &[u8],
) -> Result<Vec<u8>, CodecError> {
    if !payload.len().is_multiple_of(size_of::<f32>()) {
        return Err(CodecError::Bounds(format!(
            "f32 byte length {} is not a multiple of 4",
            payload.len()
        )));
    }
    match endianness {
        Endianness::Little => Ok(payload.to_vec()),
        Endianness::Big => {
            let mut out = Vec::with_capacity(payload.len());
            for &[b0, b1, b2, b3] in payload.as_chunks::<4>().0 {
                out.extend_from_slice(&[b3, b2, b1, b0]);
            }
            Ok(out)
        }
    }
}

pub fn decode_names_page(
    endianness: Endianness,
    name_length: u8,
    payload: &[u8],
) -> Result<NamesPage, CodecError> {
    let mut reader = ByteReader::new(payload, endianness);
    let total = reader.u8()?;
    let page_start = reader.u8()?;
    let count = reader.u8()?;
    let mut names = Vec::with_capacity(usize::from(count));
    for _ in 0..count {
        names.push(reader.fixed_string(usize::from(name_length))?);
    }
    reader.end()?;
    Ok(NamesPage {
        total,
        page_start,
        count,
        names,
    })
}

pub fn decode_channel_map(info: &DeviceInfo, payload: &[u8]) -> Result<Vec<u8>, CodecError> {
    let mut reader = ByteReader::new(payload, info.endianness);
    let map = reader.u8_vec(usize::from(info.channel_count))?;
    reader.end()?;
    Ok(map)
}

pub fn decode_set_channel_map_response(
    endianness: Endianness,
    payload: &[u8],
) -> Result<(u8, u8), CodecError> {
    let mut reader = ByteReader::new(payload, endianness);
    let channel = reader.u8()?;
    let variable = reader.u8()?;
    reader.end()?;
    Ok((channel, variable))
}

pub fn decode_rt_value(endianness: Endianness, payload: &[u8]) -> Result<f32, CodecError> {
    let mut reader = ByteReader::new(payload, endianness);
    let value = reader.f32()?;
    reader.end()?;
    Ok(value)
}

pub fn encode_set_rt_value_payload(endianness: Endianness, index: u8, value: f32) -> Vec<u8> {
    let mut writer = ByteWriter::with_exact_len(5, endianness);
    writer.u8(index).f32(value);
    // Exact capacity matches 1 + 4 bytes.
    writer.finish().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_encode_and_split_parse_matches_c_wire_format() {
        let encoded = encode_frame(MessageType::GetStatus, &[1, 2, 3]).expect("encode");
        assert_eq!(encoded[0], VSCOPE_SYNC_BYTE);
        assert_eq!(encoded[1], 5); // type(1) + payload(3) + crc(1)
        assert_eq!(encoded[2], MessageType::GetStatus as u8);
        assert_eq!(&encoded[3..6], &[1, 2, 3]);
        assert_eq!(encoded[6], crc8(&[MessageType::GetStatus as u8, 1, 2, 3]));

        let mut parser = FrameParser::default();
        assert!(parser.push(&encoded[..2], 10).is_empty());
        assert!(parser.push(&encoded[2..5], 20).is_empty());
        let frames = parser.push(&encoded[5..], 30);
        assert_eq!(
            frames,
            vec![Frame {
                msg_type: MessageType::GetStatus,
                payload: vec![1, 2, 3],
            }]
        );
    }

    #[test]
    fn parser_resets_stale_partial_frames_after_rx_timeout() {
        let encoded = encode_frame(MessageType::GetStatus, &[9, 8]).expect("encode");
        let mut parser = FrameParser::default();

        assert!(parser.push(&encoded[..2], 0).is_empty());
        let frames = parser.push(&encoded, VSCOPE_FRAME_TIMEOUT_MILLIS + 1);
        assert_eq!(
            frames,
            vec![Frame {
                msg_type: MessageType::GetStatus,
                payload: vec![9, 8],
            }]
        );
    }

    #[test]
    fn parser_reports_crc_mismatch_invalid_len_and_unknown_type() {
        let mut bad_crc = encode_frame(MessageType::GetStatus, &[1, 2, 3]).expect("encode");
        let last = bad_crc.len() - 1;
        bad_crc[last] ^= 0xff;

        let mut parser = FrameParser::default();
        let events = parser.push_events(&bad_crc, 0);
        assert!(matches!(events.as_slice(), [ParseEvent::InvalidFrame(_)]));

        let bad_len = [VSCOPE_SYNC_BYTE, 1];
        let events = parser.push_events(&bad_len, 0);
        assert!(matches!(events.as_slice(), [ParseEvent::InvalidFrame(_)]));

        let mut unknown = [VSCOPE_SYNC_BYTE, 2, 0x06, 0];
        unknown[3] = crc8(&unknown[2..3]);
        let events = parser.push_events(&unknown, 0);
        match events.as_slice() {
            [ParseEvent::InvalidFrame(err)] => {
                assert_eq!(err.reason, "Unknown message type 6");
            }
            other => panic!("expected InvalidFrame, got {other:?}"),
        }

        assert!(encode_frame(MessageType::GetFrame, &[0u8; VSCOPE_MAX_PAYLOAD + 1]).is_err());
    }

    #[test]
    fn big_endian_info_and_f32_normalization() {
        let mut writer = ByteWriter::with_exact_len(26, Endianness::Big);
        writer
            .u8(2) // channel_count
            .u16(512) // buffer_size
            .u16(20) // isr_khz
            .u8(4) // variable_count
            .u8(1) // rt_count
            .u8(0) // reserved
            .u8(16) // name_length
            .u8(Endianness::Big as u8)
            .fixed_string("be-scope", 16);
        let payload = writer.finish().expect("info payload");

        let info = decode_info(&payload).expect("decode big-endian info");
        assert_eq!(info.endianness, Endianness::Big);
        assert_eq!(info.buffer_size, 512);
        assert_eq!(info.isr_khz, 20);
        assert_eq!(info.device_name, "be-scope");

        let samples = [1.5_f32, -2.25_f32];
        let mut be_bytes = Vec::new();
        for s in samples {
            be_bytes.extend_from_slice(&s.to_be_bytes());
        }
        let le_bytes = normalize_f32_le_bytes(Endianness::Big, &be_bytes).expect("normalize");
        assert_eq!(&le_bytes[0..4], &1.5_f32.to_le_bytes());
        assert_eq!(&le_bytes[4..8], &(-2.25_f32).to_le_bytes());
    }
}
