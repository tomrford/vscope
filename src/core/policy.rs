use crate::core::{ActiveDeviceState, DeviceControlCommand};
use crate::protocol::{ControlStatus, DeviceState};

pub enum CommandDecision<'a> {
    Allowed(&'a ActiveDeviceState),
    Denied(&'static str),
}

pub fn decide_device_control<'a>(
    command: &DeviceControlCommand,
    device: Option<&'a ActiveDeviceState>,
    status: Option<&ControlStatus>,
) -> CommandDecision<'a> {
    let Some(device) = device.filter(|d| d.connected) else {
        return CommandDecision::Denied("No connected device is available.");
    };

    let Some(status) = status else {
        return CommandDecision::Denied("Device status is not available yet.");
    };

    match command {
        DeviceControlCommand::Run => {
            if status.state == DeviceState::Halted {
                CommandDecision::Allowed(device)
            } else {
                CommandDecision::Denied(
                    "Run is available only when the connected device is halted.",
                )
            }
        }
        DeviceControlCommand::Stop => {
            if matches!(status.state, DeviceState::Running | DeviceState::Acquiring) {
                CommandDecision::Allowed(device)
            } else {
                CommandDecision::Denied(
                    "Stop is available only while the connected device is running or acquiring.",
                )
            }
        }
        DeviceControlCommand::Trigger => {
            if status.state == DeviceState::Running {
                CommandDecision::Allowed(device)
            } else {
                CommandDecision::Denied(
                    "Trigger is available only while the connected device is running.",
                )
            }
        }
        DeviceControlCommand::SetTiming(_) | DeviceControlCommand::SetChannelMap { .. } => {
            if status.state == DeviceState::Halted {
                CommandDecision::Allowed(device)
            } else {
                CommandDecision::Denied(
                    "Device configuration commands are available only while the device is halted.",
                )
            }
        }
        DeviceControlCommand::SetTrigger(_) => {
            if matches!(status.state, DeviceState::Halted | DeviceState::Running) {
                CommandDecision::Allowed(device)
            } else {
                CommandDecision::Denied(
                    "Trigger configuration is available only while the device is halted or running.",
                )
            }
        }
        DeviceControlCommand::SetRtValue { .. } => CommandDecision::Allowed(device),
    }
}

pub fn can_capture_snapshot(
    device: Option<&ActiveDeviceState>,
    status: Option<&ControlStatus>,
) -> bool {
    device.is_some_and(|d| d.connected) && status.is_some_and(|s| s.snapshot_valid)
}
