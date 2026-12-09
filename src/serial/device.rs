use std::sync::{Arc, RwLock};
use std::time::Duration;

use crate::model::SerialConfig;
use crate::protocol::{
    CodecError, ControlStatus, DeviceInfo, DeviceState, DeviceTiming, DeviceTrigger, MessageType,
    SnapshotHeader, StaticMetadata, decode_channel_map, decode_frame, decode_info,
    decode_names_page, decode_rt_value, decode_set_channel_map_response, decode_snapshot_header,
    decode_status, decode_timing_response, decode_trigger, encode_set_rt_value_payload,
    encode_set_timing_payload, encode_set_trigger_payload, encode_snapshot_data_request,
    normalize_f32_le_bytes, snapshot_chunk_samples,
};
use crate::serial::client::{ClientConfig, DeviceError, RequestOptions, VScopeClient};
use crate::serial::transport::{SerialDriver, SerialError, SerialOpenOptions};

#[derive(Debug, Clone)]
pub struct OpenDeviceOptions {
    pub path: String,
    pub serial_config: SerialConfig,
    pub request_timeout: Duration,
    pub retry_attempts: u32,
}

impl OpenDeviceOptions {
    pub fn new(path: impl Into<String>, serial_config: SerialConfig) -> Self {
        Self {
            path: path.into(),
            serial_config,
            request_timeout: Duration::from_millis(500),
            retry_attempts: 2,
        }
    }
}

struct DeviceInner {
    path: String,
    info: DeviceInfo,
    client: VScopeClient,
    metadata: RwLock<StaticMetadata>,
}

#[derive(Clone)]
pub struct VScopeDevice {
    inner: Arc<DeviceInner>,
}

impl VScopeDevice {
    pub async fn open(
        driver: Arc<dyn SerialDriver>,
        options: OpenDeviceOptions,
    ) -> Result<Self, DeviceError> {
        let open_opts = SerialOpenOptions::new(options.path.clone(), options.serial_config);
        let path_for_err = options.path.clone();

        let port = tokio::task::spawn_blocking(move || driver.open(&open_opts))
            .await
            .map_err(|err| DeviceError::Transport {
                path: path_for_err.clone(),
                source: SerialError::Open {
                    path: path_for_err.clone(),
                    message: format!("serial open task failed: {err}"),
                },
            })?
            .map_err(|source| DeviceError::Transport {
                path: path_for_err.clone(),
                source,
            })?;

        let client = VScopeClient::spawn(
            options.path.clone(),
            port,
            ClientConfig::new(options.request_timeout, options.retry_attempts),
        )
        .map_err(|source| DeviceError::Transport {
            path: options.path.clone(),
            source,
        })?;

        match hydrate_device(&options.path, &client).await {
            Ok((info, metadata)) => Ok(Self {
                inner: Arc::new(DeviceInner {
                    path: options.path,
                    info,
                    client,
                    metadata: RwLock::new(metadata),
                }),
            }),
            Err(err) => {
                let _ = client.close().await;
                Err(err)
            }
        }
    }

    pub fn path(&self) -> &str {
        &self.inner.path
    }

    pub fn device_name(&self) -> &str {
        &self.inner.info.device_name
    }

    pub fn info(&self) -> &DeviceInfo {
        &self.inner.info
    }

    pub fn metadata(&self) -> StaticMetadata {
        match self.inner.metadata.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    pub async fn get_timing(&self) -> Result<DeviceTiming, DeviceError> {
        let payload = self
            .inner
            .client
            .request(
                MessageType::GetTiming,
                MessageType::GetTiming,
                Vec::new(),
                RequestOptions::default(),
            )
            .await?;
        decode_timing_response(&self.inner.info, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::GetTiming, err))
    }

    pub async fn set_timing(&self, timing: DeviceTiming) -> Result<DeviceTiming, DeviceError> {
        let request = encode_set_timing_payload(&self.inner.info, &timing)
            .map_err(|err| invalid_arg(&self.inner.path, "setTiming", err.to_string()))?;
        let payload = self
            .inner
            .client
            .request(
                MessageType::SetTiming,
                MessageType::SetTiming,
                request,
                RequestOptions::default(),
            )
            .await?;
        decode_timing_response(&self.inner.info, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::SetTiming, err))
    }

    pub async fn get_status(&self, options: RequestOptions) -> Result<ControlStatus, DeviceError> {
        request_status(
            &self.inner.path,
            &self.inner.client,
            self.inner.info.endianness,
            options,
        )
        .await
    }

    pub async fn start(&self) -> Result<ControlStatus, DeviceError> {
        self.set_state(DeviceState::Running).await
    }

    pub async fn stop(&self) -> Result<ControlStatus, DeviceError> {
        self.set_state(DeviceState::Halted).await
    }

    pub async fn trigger(&self) -> Result<ControlStatus, DeviceError> {
        let mut status = self.set_state(DeviceState::Acquiring).await?;
        status.state = DeviceState::Acquiring;
        status.snapshot_valid = false;
        Ok(status)
    }

    async fn set_state(&self, state: DeviceState) -> Result<ControlStatus, DeviceError> {
        if !matches!(
            state,
            DeviceState::Halted | DeviceState::Running | DeviceState::Acquiring
        ) {
            return Err(invalid_arg(
                &self.inner.path,
                "setState",
                "state must be Halted, Running, or Acquiring",
            ));
        }
        let payload = self
            .inner
            .client
            .request(
                MessageType::SetState,
                MessageType::SetState,
                vec![state as u8],
                RequestOptions::default(),
            )
            .await?;
        decode_status(self.inner.info.endianness, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::SetState, err))
    }

    pub async fn get_frame(&self, options: RequestOptions) -> Result<Vec<f32>, DeviceError> {
        let payload = self
            .inner
            .client
            .request(
                MessageType::GetFrame,
                MessageType::GetFrame,
                Vec::new(),
                options,
            )
            .await?;
        decode_frame(&self.inner.info, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::GetFrame, err))
    }

    pub async fn get_snapshot_header(&self) -> Result<SnapshotHeader, DeviceError> {
        let payload = self
            .inner
            .client
            .request(
                MessageType::GetSnapshotHeader,
                MessageType::GetSnapshotHeader,
                Vec::new(),
                RequestOptions::default(),
            )
            .await?;
        decode_snapshot_header(&self.inner.info, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::GetSnapshotHeader, err))
    }

    pub async fn collect_snapshot_bytes(
        &self,
        header: Option<&SnapshotHeader>,
    ) -> Result<Vec<u8>, DeviceError> {
        let owned_header;
        let header = match header {
            Some(h) => h,
            None => {
                owned_header = self.get_snapshot_header().await?;
                &owned_header
            }
        };

        let chunk_samples = snapshot_chunk_samples(header.channel_count);
        if chunk_samples == 0 {
            return Err(invalid_arg(
                &self.inner.path,
                "getSnapshotData",
                "channelCount must be positive",
            ));
        }

        let total_samples = usize::from(header.sample_count);
        let total_bytes = total_samples
            .saturating_mul(usize::from(header.channel_count))
            .saturating_mul(size_of::<f32>());
        let mut output = Vec::with_capacity(total_bytes);

        let mut start_sample: usize = 0;
        while start_sample < total_samples {
            let count = chunk_samples.min(total_samples - start_sample);
            let start_u16 = u16::try_from(start_sample).map_err(|_| {
                invalid_arg(
                    &self.inner.path,
                    "getSnapshotData",
                    "startSample exceeds u16 range",
                )
            })?;
            let count_u8 = u8::try_from(count).map_err(|_| {
                invalid_arg(
                    &self.inner.path,
                    "getSnapshotData",
                    "count exceeds u8 range",
                )
            })?;

            let request = encode_snapshot_data_request(
                self.inner.info.endianness,
                header.channel_count,
                start_u16,
                count_u8,
            )
            .map_err(|err| invalid_arg(&self.inner.path, "getSnapshotData", err.to_string()))?;

            let payload = self
                .inner
                .client
                .request(
                    MessageType::GetSnapshotData,
                    MessageType::GetSnapshotData,
                    request,
                    RequestOptions::default(),
                )
                .await?;

            let expected_len = count * usize::from(header.channel_count) * size_of::<f32>();
            if payload.len() != expected_len {
                return Err(DeviceError::Decode {
                    path: self.inner.path.clone(),
                    message_type: MessageType::GetSnapshotData,
                    reason: format!("Expected {expected_len} bytes, got {}", payload.len()),
                });
            }

            let normalized = normalize_f32_le_bytes(self.inner.info.endianness, &payload)
                .map_err(|err| decode_err(&self.inner.path, MessageType::GetSnapshotData, err))?;
            output.extend_from_slice(&normalized);
            start_sample += count;
        }

        Ok(output)
    }

    pub async fn get_channel_map(&self) -> Result<Vec<u8>, DeviceError> {
        request_channel_map(&self.inner.path, &self.inner.client, &self.inner.info).await
    }

    pub async fn set_channel_map(&self, channel: u8, variable: u8) -> Result<Vec<u8>, DeviceError> {
        if channel >= self.inner.info.channel_count {
            return Err(invalid_arg(
                &self.inner.path,
                "setChannelMap",
                format!(
                    "channel must be between 0 and {}",
                    self.inner.info.channel_count.saturating_sub(1)
                ),
            ));
        }
        if variable >= self.inner.info.variable_count {
            return Err(invalid_arg(
                &self.inner.path,
                "setChannelMap",
                format!(
                    "variable must be between 0 and {}",
                    self.inner.info.variable_count.saturating_sub(1)
                ),
            ));
        }

        let payload = self
            .inner
            .client
            .request(
                MessageType::SetChannelMap,
                MessageType::SetChannelMap,
                vec![channel, variable],
                RequestOptions::default(),
            )
            .await?;

        let (updated_channel, updated_variable) =
            decode_set_channel_map_response(self.inner.info.endianness, &payload)
                .map_err(|err| decode_err(&self.inner.path, MessageType::SetChannelMap, err))?;

        let mut guard = match self.inner.metadata.write() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.channel_map.len() != usize::from(self.inner.info.channel_count) {
            guard.channel_map = vec![0; usize::from(self.inner.info.channel_count)];
        }
        if let Some(slot) = guard.channel_map.get_mut(usize::from(updated_channel)) {
            *slot = updated_variable;
        }
        Ok(guard.channel_map.clone())
    }

    pub async fn get_rt_value(&self, index: u8) -> Result<f32, DeviceError> {
        if index >= self.inner.info.rt_count {
            return Err(invalid_arg(
                &self.inner.path,
                "rtBuffer",
                format!(
                    "index must be between 0 and {}",
                    self.inner.info.rt_count.saturating_sub(1)
                ),
            ));
        }

        let payload = self
            .inner
            .client
            .request(
                MessageType::GetRtBuffer,
                MessageType::GetRtBuffer,
                vec![index],
                RequestOptions::default(),
            )
            .await?;
        decode_rt_value(self.inner.info.endianness, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::GetRtBuffer, err))
    }

    pub async fn set_rt_value(&self, index: u8, value: f32) -> Result<f32, DeviceError> {
        if index >= self.inner.info.rt_count {
            return Err(invalid_arg(
                &self.inner.path,
                "rtBuffer",
                format!(
                    "index must be between 0 and {}",
                    self.inner.info.rt_count.saturating_sub(1)
                ),
            ));
        }

        let request = encode_set_rt_value_payload(self.inner.info.endianness, index, value);
        let payload = self
            .inner
            .client
            .request(
                MessageType::SetRtBuffer,
                MessageType::SetRtBuffer,
                request,
                RequestOptions::default(),
            )
            .await?;
        decode_rt_value(self.inner.info.endianness, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::SetRtBuffer, err))
    }

    pub async fn get_trigger(&self) -> Result<DeviceTrigger, DeviceError> {
        let payload = self
            .inner
            .client
            .request(
                MessageType::GetTrigger,
                MessageType::GetTrigger,
                Vec::new(),
                RequestOptions::default(),
            )
            .await?;
        decode_trigger(self.inner.info.endianness, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::GetTrigger, err))
    }

    pub async fn set_trigger(&self, trigger: DeviceTrigger) -> Result<DeviceTrigger, DeviceError> {
        let request = encode_set_trigger_payload(&self.inner.info, &trigger)
            .map_err(|err| invalid_arg(&self.inner.path, "setTrigger", err.to_string()))?;
        let payload = self
            .inner
            .client
            .request(
                MessageType::SetTrigger,
                MessageType::SetTrigger,
                request,
                RequestOptions::default(),
            )
            .await?;
        decode_trigger(self.inner.info.endianness, &payload)
            .map_err(|err| decode_err(&self.inner.path, MessageType::SetTrigger, err))
    }

    pub async fn wait_closed(&self) -> Result<(), DeviceError> {
        self.inner.client.wait_closed().await
    }

    pub async fn close(&self) -> Result<(), SerialError> {
        self.inner.client.close().await
    }
}

async fn hydrate_device(
    path: &str,
    client: &VScopeClient,
) -> Result<(DeviceInfo, StaticMetadata), DeviceError> {
    let info_payload = client
        .request(
            MessageType::GetInfo,
            MessageType::GetInfo,
            Vec::new(),
            RequestOptions::default(),
        )
        .await?;
    let info =
        decode_info(&info_payload).map_err(|err| decode_err(path, MessageType::GetInfo, err))?;

    let status = request_status(path, client, info.endianness, RequestOptions::default()).await?;

    let variables = request_names(
        path,
        client,
        &info,
        MessageType::GetVarList,
        info.variable_count,
    )
    .await?;

    let (rt_labels, channel_map) = if status.state == DeviceState::Misconfigured {
        (Vec::new(), Vec::new())
    } else {
        let rt_labels =
            request_names(path, client, &info, MessageType::GetRtLabels, info.rt_count).await?;
        let channel_map = request_channel_map(path, client, &info).await?;
        (rt_labels, channel_map)
    };

    let metadata = StaticMetadata {
        info: info.clone(),
        variables,
        rt_labels,
        channel_map,
    };
    Ok((info, metadata))
}

async fn request_status(
    path: &str,
    client: &VScopeClient,
    endianness: crate::protocol::Endianness,
    options: RequestOptions,
) -> Result<ControlStatus, DeviceError> {
    let payload = client
        .request(
            MessageType::GetStatus,
            MessageType::GetStatus,
            Vec::new(),
            options,
        )
        .await?;
    decode_status(endianness, &payload).map_err(|err| decode_err(path, MessageType::GetStatus, err))
}

async fn request_channel_map(
    path: &str,
    client: &VScopeClient,
    info: &DeviceInfo,
) -> Result<Vec<u8>, DeviceError> {
    let payload = client
        .request(
            MessageType::GetChannelMap,
            MessageType::GetChannelMap,
            Vec::new(),
            RequestOptions::default(),
        )
        .await?;
    decode_channel_map(info, &payload)
        .map_err(|err| decode_err(path, MessageType::GetChannelMap, err))
}

async fn request_names(
    path: &str,
    client: &VScopeClient,
    info: &DeviceInfo,
    request_type: MessageType,
    expected_total: u8,
) -> Result<Vec<String>, DeviceError> {
    let mut start: u8 = 0;
    let mut names = Vec::with_capacity(usize::from(expected_total));

    loop {
        let payload = client
            .request(
                request_type,
                request_type,
                vec![start, 0xff],
                RequestOptions::default(),
            )
            .await?;
        let page = decode_names_page(info.endianness, info.name_length, &payload)
            .map_err(|err| decode_err(path, request_type, err))?;

        names.extend(page.names);
        let total = usize::from(page.total);
        if page.count == 0 || names.len() >= total || names.len() >= usize::from(expected_total) {
            names.truncate(total);
            return Ok(names);
        }

        start = page.page_start.saturating_add(page.count);
    }
}

fn decode_err(path: &str, message_type: MessageType, err: CodecError) -> DeviceError {
    DeviceError::Decode {
        path: path.to_owned(),
        message_type,
        reason: err.to_string(),
    }
}

fn invalid_arg(path: &str, operation: &'static str, reason: impl Into<String>) -> DeviceError {
    DeviceError::InvalidArgument {
        path: path.to_owned(),
        operation,
        reason: reason.into(),
    }
}
