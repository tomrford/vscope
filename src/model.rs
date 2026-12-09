use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::{Map, Value};
use thiserror::Error;

pub const SNAPSHOT_SAMPLE_FORMAT: &str = "f32le-interleaved-v1";
pub const DEFAULT_BAUD_RATE: u32 = 312_500;
pub const DEFAULT_RUNTIME_PORT: u16 = 5174;

pub type JsonObject = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ModelError {
    #[error("{0}")]
    Invalid(String),
}

/// Non-empty persistent identifier (e.g. snapshot ID).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct PersistentId(String);

impl PersistentId {
    pub fn new(value: impl Into<String>) -> Result<Self, ModelError> {
        let value = value.into();
        if value.is_empty() {
            return Err(ModelError::Invalid(
                "PersistentId must not be empty".to_owned(),
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for PersistentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for PersistentId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for PersistentId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Canonical millisecond-precision UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct Timestamp(String);

impl Timestamp {
    pub fn parse(value: impl Into<String>) -> Result<Self, ModelError> {
        let value = value.into();
        let millis = parse_canonical_utc_millis(&value)?;
        let canonical = format_utc_millis(millis)?;
        if canonical != value {
            return Err(ModelError::Invalid(
                "Timestamp must be a canonical UTC ISO 8601 string".to_owned(),
            ));
        }
        Ok(Self(value))
    }

    pub fn from_unix_millis(millis: i64) -> Result<Self, ModelError> {
        Ok(Self(format_utc_millis(millis)?))
    }

    pub fn now() -> Self {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
            .unwrap_or(0);
        Self(format_utc_millis(millis).unwrap_or_else(|_| "1970-01-01T00:00:00.000Z".to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn to_unix_millis(&self) -> i64 {
        // Guaranteed valid by construction.
        parse_canonical_utc_millis(&self.0).unwrap_or(0)
    }
}

impl fmt::Display for Timestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for Timestamp {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for Timestamp {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse(raw).map_err(de::Error::custom)
    }
}

fn parse_canonical_utc_millis(s: &str) -> Result<i64, ModelError> {
    let err =
        || ModelError::Invalid("Timestamp must be a canonical UTC ISO 8601 string".to_owned());
    let b = s.as_bytes();
    // Canonical JS `Date.prototype.toISOString()` for 4-digit years:
    // YYYY-MM-DDTHH:MM:SS.sssZ (24 bytes)
    if b.len() != 24
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'.'
        || b[23] != b'Z'
    {
        return Err(err());
    }

    let year = parse_digits(&b[0..4]).ok_or_else(err)? as i64;
    let month = parse_digits(&b[5..7]).ok_or_else(err)?;
    let day = parse_digits(&b[8..10]).ok_or_else(err)?;
    let hour = parse_digits(&b[11..13]).ok_or_else(err)?;
    let minute = parse_digits(&b[14..16]).ok_or_else(err)?;
    let second = parse_digits(&b[17..19]).ok_or_else(err)?;
    let millis = parse_digits(&b[20..23]).ok_or_else(err)?;

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
        || millis > 999
    {
        return Err(err());
    }

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second);
    Ok(secs * 1_000 + i64::from(millis))
}

fn format_utc_millis(unix_millis: i64) -> Result<String, ModelError> {
    let total_secs = unix_millis.div_euclid(1_000);
    let millis = unix_millis.rem_euclid(1_000) as u32;
    let days = total_secs.div_euclid(86_400);
    let sec_of_day = total_secs.rem_euclid(86_400) as u32;
    let hour = sec_of_day / 3_600;
    let minute = (sec_of_day % 3_600) / 60;
    let second = sec_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    if !(0..=9999).contains(&year) {
        return Err(ModelError::Invalid(format!(
            "Timestamp year {year} out of 4-digit range"
        )));
    }
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

fn parse_digits(bytes: &[u8]) -> Option<u32> {
    let mut acc: u32 = 0;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        acc = acc * 10 + u32::from(byte - b'0');
    }
    Some(acc)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Howard Hinnant's days-to-civil algorithm (inverse of `days_from_civil`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TriggerMode {
    Disabled,
    Rising,
    Falling,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SerialParity {
    None,
    Even,
    Mark,
    Odd,
    Space,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SerialDataBits {
    Five = 5,
    Six = 6,
    Seven = 7,
    Eight = 8,
}

impl Serialize for SerialDataBits {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_u8(*self as u8)
    }
}

impl<'de> Deserialize<'de> for SerialDataBits {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match u8::deserialize(deserializer)? {
            5 => Ok(Self::Five),
            6 => Ok(Self::Six),
            7 => Ok(Self::Seven),
            8 => Ok(Self::Eight),
            other => Err(de::Error::custom(format!(
                "dataBits must be 5, 6, 7, or 8, got {other}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SerialStopBits {
    One,
    OnePointFive,
    Two,
}

impl Serialize for SerialStopBits {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::One => serializer.serialize_u8(1),
            Self::OnePointFive => serializer.serialize_f64(1.5),
            Self::Two => serializer.serialize_u8(2),
        }
    }
}

impl<'de> Deserialize<'de> for SerialStopBits {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = f64::deserialize(deserializer)?;
        if value == 1.0 {
            Ok(Self::One)
        } else if value == 1.5 {
            Ok(Self::OnePointFive)
        } else if value == 2.0 {
            Ok(Self::Two)
        } else {
            Err(de::Error::custom(format!(
                "stopBits must be 1, 1.5, or 2, got {value}"
            )))
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialConfig {
    pub baud_rate: u32,
    pub data_bits: SerialDataBits,
    pub stop_bits: SerialStopBits,
    pub parity: SerialParity,
    #[serde(default = "default_true")]
    pub dtr: bool,
    #[serde(default = "default_true")]
    pub rts: bool,
}

impl Default for SerialConfig {
    fn default() -> Self {
        Self {
            baud_rate: DEFAULT_BAUD_RATE,
            data_bits: SerialDataBits::Eight,
            stop_bits: SerialStopBits::One,
            parity: SerialParity::None,
            dtr: true,
            rts: true,
        }
    }
}

impl SerialConfig {
    pub fn validate(&self) -> Result<(), ModelError> {
        if self.baud_rate == 0 {
            return Err(ModelError::Invalid(
                "baudRate must be a positive integer".to_owned(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollingSettings {
    pub state_hz: f64,
    pub frame_hz: f64,
    pub serial_timeout_ms: u32,
    pub retry_attempts: u32,
}

impl Default for PollingSettings {
    fn default() -> Self {
        Self {
            state_hz: 4.0,
            frame_hz: 30.0,
            serial_timeout_ms: 500,
            retry_attempts: 2,
        }
    }
}

impl PollingSettings {
    pub fn validate(&self) -> Result<(), ModelError> {
        if !self.state_hz.is_finite() || !(0.1..=50.0).contains(&self.state_hz) {
            return Err(ModelError::Invalid(
                "polling.stateHz must be between 0.1 and 50".to_owned(),
            ));
        }
        if !self.frame_hz.is_finite() || !(0.1..=100.0).contains(&self.frame_hz) {
            return Err(ModelError::Invalid(
                "polling.frameHz must be between 0.1 and 100".to_owned(),
            ));
        }
        if self.serial_timeout_ms == 0 {
            return Err(ModelError::Invalid(
                "polling.serialTimeoutMs must be a positive integer".to_owned(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RetentionDays {
    Never,
    Days(u16),
}

impl RetentionDays {
    pub fn validate(self) -> Result<(), ModelError> {
        if let Self::Days(days) = self
            && !(1..=3650).contains(&days)
        {
            return Err(ModelError::Invalid(
                "snapshots.retentionDays must be between 1 and 3650 or \"never\"".to_owned(),
            ));
        }
        Ok(())
    }
}

impl Serialize for RetentionDays {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Never => serializer.serialize_str("never"),
            Self::Days(days) => serializer.serialize_u16(*days),
        }
    }
}

impl<'de> Deserialize<'de> for RetentionDays {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct Visitor;

        impl de::Visitor<'_> for Visitor {
            type Value = RetentionDays;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an integer between 1 and 3650 or \"never\"")
            }

            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                if v == "never" {
                    Ok(RetentionDays::Never)
                } else {
                    Err(E::custom(format!("invalid retentionDays string: {v}")))
                }
            }

            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                if (1..=3650).contains(&v) {
                    Ok(RetentionDays::Days(v as u16))
                } else {
                    Err(E::custom(format!(
                        "retentionDays {v} out of range 1..=3650"
                    )))
                }
            }

            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                if (1..=3650).contains(&v) {
                    Ok(RetentionDays::Days(v as u16))
                } else {
                    Err(E::custom(format!(
                        "retentionDays {v} out of range 1..=3650"
                    )))
                }
            }
        }

        deserializer.deserialize_any(Visitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSettings {
    pub retention_days: RetentionDays,
}

impl Default for SnapshotSettings {
    fn default() -> Self {
        Self {
            retention_days: RetentionDays::Never,
        }
    }
}

impl SnapshotSettings {
    pub fn validate(&self) -> Result<(), ModelError> {
        self.retention_days.validate()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveViewSettings {
    pub buffer_duration_seconds: f64,
}

impl Default for LiveViewSettings {
    fn default() -> Self {
        Self {
            buffer_duration_seconds: 30.0,
        }
    }
}

impl LiveViewSettings {
    pub fn validate(&self) -> Result<(), ModelError> {
        if !self.buffer_duration_seconds.is_finite()
            || !(1.0..=3600.0).contains(&self.buffer_duration_seconds)
        {
            return Err(ModelError::Invalid(
                "liveView.bufferDurationSeconds must be between 1 and 3600".to_owned(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSettings {
    pub port: u16,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        Self {
            port: DEFAULT_RUNTIME_PORT,
        }
    }
}

impl NetworkSettings {
    pub fn validate(&self) -> Result<(), ModelError> {
        if self.port == 0 {
            return Err(ModelError::Invalid(
                "network.port must be between 1 and 65535".to_owned(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: Theme,
    #[serde(default)]
    pub last_device_path: Option<String>,
    pub default_serial_config: SerialConfig,
    pub polling: PollingSettings,
    pub snapshots: SnapshotSettings,
    pub live_view: LiveViewSettings,
    pub network: NetworkSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            last_device_path: None,
            default_serial_config: SerialConfig::default(),
            polling: PollingSettings::default(),
            snapshots: SnapshotSettings::default(),
            live_view: LiveViewSettings::default(),
            network: NetworkSettings::default(),
        }
    }
}

impl Settings {
    pub fn validate(&self) -> Result<(), ModelError> {
        self.default_serial_config.validate()?;
        self.polling.validate()?;
        self.snapshots.validate()?;
        self.live_view.validate()?;
        self.network.validate()?;
        Ok(())
    }

    pub fn apply_patch(&self, patch: &SettingsPatch) -> Result<Self, ModelError> {
        let mut next = self.clone();
        if let Some(theme) = patch.theme {
            next.theme = theme;
        }
        if let Some(last_device_path) = &patch.last_device_path {
            next.last_device_path = last_device_path.clone();
        }
        if let Some(serial) = &patch.default_serial_config {
            if let Some(baud_rate) = serial.baud_rate {
                next.default_serial_config.baud_rate = baud_rate;
            }
            if let Some(data_bits) = serial.data_bits {
                next.default_serial_config.data_bits = data_bits;
            }
            if let Some(stop_bits) = serial.stop_bits {
                next.default_serial_config.stop_bits = stop_bits;
            }
            if let Some(parity) = serial.parity {
                next.default_serial_config.parity = parity;
            }
            if let Some(dtr) = serial.dtr {
                next.default_serial_config.dtr = dtr;
            }
            if let Some(rts) = serial.rts {
                next.default_serial_config.rts = rts;
            }
        }
        if let Some(polling) = &patch.polling {
            if let Some(state_hz) = polling.state_hz {
                next.polling.state_hz = state_hz;
            }
            if let Some(frame_hz) = polling.frame_hz {
                next.polling.frame_hz = frame_hz;
            }
            if let Some(serial_timeout_ms) = polling.serial_timeout_ms {
                next.polling.serial_timeout_ms = serial_timeout_ms;
            }
            if let Some(retry_attempts) = polling.retry_attempts {
                next.polling.retry_attempts = retry_attempts;
            }
        }
        if let Some(snapshots) = &patch.snapshots
            && let Some(retention_days) = snapshots.retention_days
        {
            next.snapshots.retention_days = retention_days;
        }
        if let Some(live_view) = &patch.live_view
            && let Some(buffer_duration_seconds) = live_view.buffer_duration_seconds
        {
            next.live_view.buffer_duration_seconds = buffer_duration_seconds;
        }
        if let Some(network) = &patch.network
            && let Some(port) = network.port
        {
            next.network.port = port;
        }
        next.validate()?;
        Ok(next)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialConfigPatch {
    pub baud_rate: Option<u32>,
    pub data_bits: Option<SerialDataBits>,
    pub stop_bits: Option<SerialStopBits>,
    pub parity: Option<SerialParity>,
    pub dtr: Option<bool>,
    pub rts: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollingSettingsPatch {
    pub state_hz: Option<f64>,
    pub frame_hz: Option<f64>,
    pub serial_timeout_ms: Option<u32>,
    pub retry_attempts: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSettingsPatch {
    pub retention_days: Option<RetentionDays>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveViewSettingsPatch {
    pub buffer_duration_seconds: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSettingsPatch {
    pub port: Option<u16>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub theme: Option<Theme>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub last_device_path: Option<Option<String>>,
    pub default_serial_config: Option<SerialConfigPatch>,
    pub polling: Option<PollingSettingsPatch>,
    pub snapshots: Option<SnapshotSettingsPatch>,
    pub live_view: Option<LiveViewSettingsPatch>,
    pub network: Option<NetworkSettingsPatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryState {
    pub pending: bool,
    pub message: Option<String>,
}

impl RecoveryState {
    pub fn none() -> Self {
        Self {
            pending: false,
            message: None,
        }
    }

    pub fn pending(message: impl Into<String>) -> Self {
        Self {
            pending: true,
            message: Some(message.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsState {
    pub settings: Settings,
    pub recovery: RecoveryState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDeviceRef {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotTrigger {
    pub threshold: f64,
    pub channel: u32,
    pub mode: TriggerMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSampleDescriptor {
    pub format: String,
    pub channel_count: u32,
    pub sample_count: u32,
    pub byte_length: usize,
    pub stored: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDraft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<PersistentId>,
    pub label: String,
    pub device: SnapshotDeviceRef,
    pub channel_count: u32,
    pub sample_count: u32,
    pub sample_rate_hz: Option<f64>,
    pub total_duration_seconds: f64,
    pub pre_trigger_seconds: f64,
    pub channel_map: Vec<u32>,
    pub trigger: SnapshotTrigger,
    pub rt_values: Vec<f64>,
    pub metadata: JsonObject,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<Timestamp>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRecord {
    pub id: PersistentId,
    pub label: String,
    pub device: SnapshotDeviceRef,
    pub sample: SnapshotSampleDescriptor,
    pub sample_rate_hz: Option<f64>,
    pub total_duration_seconds: f64,
    pub pre_trigger_seconds: f64,
    pub channel_map: Vec<u32>,
    pub trigger: SnapshotTrigger,
    pub rt_values: Vec<f64>,
    pub metadata: JsonObject,
    pub favorite: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

impl SnapshotRecord {
    pub fn validate(&self) -> Result<(), ModelError> {
        if self.label.is_empty() {
            return Err(ModelError::Invalid(
                "snapshot label must not be empty".to_owned(),
            ));
        }
        if self.sample.format != SNAPSHOT_SAMPLE_FORMAT {
            return Err(ModelError::Invalid(format!(
                "unsupported snapshot sample format: {}",
                self.sample.format
            )));
        }
        if self.sample.channel_count == 0 {
            return Err(ModelError::Invalid(
                "snapshot channelCount must be positive".to_owned(),
            ));
        }
        if self.channel_map.len() != self.sample.channel_count as usize {
            return Err(ModelError::Invalid(format!(
                "channelMap length {} does not match channelCount {}",
                self.channel_map.len(),
                self.sample.channel_count
            )));
        }
        if self.trigger.channel >= self.sample.channel_count {
            return Err(ModelError::Invalid(format!(
                "trigger channel {} is outside channelCount {}",
                self.trigger.channel, self.sample.channel_count
            )));
        }
        if !self.trigger.threshold.is_finite() {
            return Err(ModelError::Invalid(
                "trigger threshold must be finite".to_owned(),
            ));
        }
        if let Some(rate) = self.sample_rate_hz
            && (!rate.is_finite() || rate < 0.0)
        {
            return Err(ModelError::Invalid(
                "sampleRateHz must be a non-negative finite number".to_owned(),
            ));
        }
        if !self.total_duration_seconds.is_finite() || self.total_duration_seconds < 0.0 {
            return Err(ModelError::Invalid(
                "totalDurationSeconds must be a non-negative finite number".to_owned(),
            ));
        }
        if !self.pre_trigger_seconds.is_finite() || self.pre_trigger_seconds < 0.0 {
            return Err(ModelError::Invalid(
                "preTriggerSeconds must be a non-negative finite number".to_owned(),
            ));
        }
        if self.pre_trigger_seconds > self.total_duration_seconds {
            return Err(ModelError::Invalid(format!(
                "preTriggerSeconds {} exceeds totalDurationSeconds {}",
                self.pre_trigger_seconds, self.total_duration_seconds
            )));
        }
        if self.rt_values.iter().any(|v| !v.is_finite()) {
            return Err(ModelError::Invalid(
                "rtValues must all be finite".to_owned(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotSamplesWrite {
    pub format: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotSampleBlob {
    pub snapshot_id: PersistentId,
    pub format: String,
    pub channel_count: u32,
    pub sample_count: u32,
    pub byte_length: usize,
    pub data: Vec<u8>,
    pub updated_at: Timestamp,
}

pub fn snapshot_sample_byte_length(channel_count: usize, sample_count: usize) -> Option<usize> {
    channel_count
        .checked_mul(sample_count)?
        .checked_mul(size_of::<f32>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamp_validates_canonical_utc_and_leap_years() {
        let ts = Timestamp::parse("2026-07-15T18:42:03.123Z").expect("valid timestamp");
        assert_eq!(ts.as_str(), "2026-07-15T18:42:03.123Z");
        assert_eq!(
            Timestamp::from_unix_millis(ts.to_unix_millis())
                .expect("round-trip")
                .as_str(),
            ts.as_str()
        );

        let leap = Timestamp::parse("2024-02-29T23:59:59.999Z").expect("valid leap day");
        assert_eq!(
            Timestamp::from_unix_millis(leap.to_unix_millis() + 1)
                .expect("next ms")
                .as_str(),
            "2024-03-01T00:00:00.000Z"
        );

        for invalid in [
            "not-a-date",
            "2026-02-31T00:00:00.000Z",
            "2025-02-29T00:00:00.000Z",
            "2026-07-15T20:42:03.123+02:00",
            "2026-07-15T18:42:03Z",
        ] {
            assert!(
                Timestamp::parse(invalid).is_err(),
                "expected timestamp {invalid:?} to fail"
            );
        }
    }

    #[test]
    fn settings_json_compat_and_patch_semantics() {
        // Legacy persisted settings JSON omitting dtr/rts and lastDevicePath.
        let json = r#"{
            "theme": "dark",
            "defaultSerialConfig": {
                "baudRate": 312500,
                "dataBits": 8,
                "stopBits": 1.5,
                "parity": "none"
            },
            "polling": {
                "stateHz": 4,
                "frameHz": 30,
                "serialTimeoutMs": 500,
                "retryAttempts": 2
            },
            "snapshots": { "retentionDays": "never" },
            "liveView": { "bufferDurationSeconds": 30 },
            "network": { "port": 5174 }
        }"#;

        let settings: Settings = serde_json::from_str(json).expect("deserialize legacy settings");
        assert!(settings.default_serial_config.dtr);
        assert!(settings.default_serial_config.rts);
        assert_eq!(
            settings.default_serial_config.stop_bits,
            SerialStopBits::OnePointFive
        );
        assert_eq!(settings.last_device_path, None);

        // Set lastDevicePath, then preserve it when omitted, then clear with explicit null.
        let patch_set: SettingsPatch = serde_json::from_str(
            r#"{"lastDevicePath": "/dev/ttyACM0", "snapshots": {"retentionDays": 14}}"#,
        )
        .expect("patch set");
        let updated = settings.apply_patch(&patch_set).expect("apply set");
        assert_eq!(updated.last_device_path.as_deref(), Some("/dev/ttyACM0"));
        assert_eq!(updated.snapshots.retention_days, RetentionDays::Days(14));

        let patch_omit: SettingsPatch =
            serde_json::from_str(r#"{"theme": "light"}"#).expect("patch omit");
        let preserved = updated.apply_patch(&patch_omit).expect("apply omit");
        assert_eq!(preserved.last_device_path.as_deref(), Some("/dev/ttyACM0"));
        assert_eq!(preserved.theme, Theme::Light);

        let patch_clear: SettingsPatch =
            serde_json::from_str(r#"{"lastDevicePath": null}"#).expect("patch clear");
        let cleared = preserved.apply_patch(&patch_clear).expect("apply clear");
        assert_eq!(cleared.last_device_path, None);

        // Out-of-range values are rejected.
        let bad_patch: SettingsPatch =
            serde_json::from_str(r#"{"polling": {"stateHz": 0.0}}"#).expect("bad patch json");
        assert!(cleared.apply_patch(&bad_patch).is_err());

        assert!(serde_json::from_str::<RetentionDays>("0").is_err());
        assert!(serde_json::from_str::<RetentionDays>("3651").is_err());
    }

    #[test]
    fn snapshot_record_enforces_channel_and_timing_invariants() {
        let ts = Timestamp::parse("2026-07-15T18:42:03.123Z").expect("ts");
        let base = SnapshotRecord {
            id: PersistentId::new("snap-1").expect("id"),
            label: "capture".to_owned(),
            device: SnapshotDeviceRef {
                name: "scope".to_owned(),
            },
            sample: SnapshotSampleDescriptor {
                format: SNAPSHOT_SAMPLE_FORMAT.to_owned(),
                channel_count: 2,
                sample_count: 100,
                byte_length: snapshot_sample_byte_length(2, 100).expect("bytes"),
                stored: true,
            },
            sample_rate_hz: Some(10_000.0),
            total_duration_seconds: 0.01,
            pre_trigger_seconds: 0.002,
            channel_map: vec![0, 1],
            trigger: SnapshotTrigger {
                threshold: 1.5,
                channel: 1,
                mode: TriggerMode::Rising,
            },
            rt_values: vec![0.5],
            metadata: JsonObject::new(),
            favorite: false,
            created_at: ts.clone(),
            updated_at: ts,
        };
        assert!(base.validate().is_ok());

        let mut bad_map = base.clone();
        bad_map.channel_map = vec![0];
        assert!(bad_map.validate().is_err());

        let mut bad_trig = base.clone();
        bad_trig.trigger.channel = 2;
        assert!(bad_trig.validate().is_err());

        let mut bad_timing = base;
        bad_timing.pre_trigger_seconds = 0.02;
        assert!(bad_timing.validate().is_err());
    }
}
