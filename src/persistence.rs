use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, params};
use thiserror::Error;
use uuid::Uuid;

use crate::model::{
    JsonObject, PersistentId, RecoveryState, SNAPSHOT_SAMPLE_FORMAT, Settings, SettingsPatch,
    SettingsState, SnapshotDeviceRef, SnapshotDraft, SnapshotRecord, SnapshotSampleBlob,
    SnapshotSampleDescriptor, SnapshotSamplesWrite, SnapshotTrigger, Timestamp,
    snapshot_sample_byte_length,
};

const CORRUPT_SETTINGS_MESSAGE: &str = "Corrupt settings were reset to defaults.";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PersistenceError {
    #[error("failed to open database {path}: {reason}")]
    Open { path: String, reason: String },
    #[error("database migration failed: {reason}")]
    Migration { reason: String },
    #[error("database query failed ({operation}): {reason}")]
    Query { operation: String, reason: String },
    #[error("validation failed ({operation}): {reason}")]
    Validation { operation: String, reason: String },
    #[error("snapshot not found: {id}")]
    SnapshotNotFound { id: PersistentId },
}

#[derive(Clone)]
pub struct Persistence {
    path: String,
    conn: Arc<Mutex<Connection>>,
}

impl Persistence {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, PersistenceError> {
        let path_ref = path.as_ref();
        let path_str = path_ref.to_string_lossy().into_owned();

        let conn = if path_str == ":memory:" {
            Connection::open_in_memory().map_err(|err| PersistenceError::Open {
                path: path_str.clone(),
                reason: err.to_string(),
            })?
        } else {
            if let Some(parent) = path_ref.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent).map_err(|err| PersistenceError::Open {
                    path: path_str.clone(),
                    reason: format!("failed to create directory {}: {err}", parent.display()),
                })?;
            }
            Connection::open(path_ref).map_err(|err| PersistenceError::Open {
                path: path_str.clone(),
                reason: err.to_string(),
            })?
        };

        configure_and_migrate(&conn, path_str == ":memory:")?;

        Ok(Self {
            path: path_str,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn open_in_memory() -> Result<Self, PersistenceError> {
        Self::open(PathBuf::from(":memory:"))
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    async fn run_blocking<T, F>(&self, operation: &'static str, f: F) -> Result<T, PersistenceError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, PersistenceError> + Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = match conn.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            f(&mut guard)
        })
        .await
        .map_err(|err| PersistenceError::Query {
            operation: operation.to_owned(),
            reason: format!("blocking database task failed: {err}"),
        })?
    }

    pub async fn read_settings(&self) -> Result<SettingsState, PersistenceError> {
        self.run_blocking("read settings", |conn| read_settings_sync(conn))
            .await
    }

    pub async fn write_settings(
        &self,
        settings: Settings,
    ) -> Result<SettingsState, PersistenceError> {
        self.run_blocking("write settings", move |conn| {
            settings
                .validate()
                .map_err(|err| validation_err("write settings", err.to_string()))?;
            write_singleton_sync(conn, &settings, false)?;
            Ok(SettingsState {
                settings,
                recovery: RecoveryState::none(),
            })
        })
        .await
    }

    pub async fn patch_settings(
        &self,
        patch: SettingsPatch,
    ) -> Result<SettingsState, PersistenceError> {
        self.run_blocking("patch settings", move |conn| {
            let tx = conn
                .transaction()
                .map_err(|err| query_err("patch settings transaction", err))?;
            let current = read_settings_sync(&tx)?;
            let merged = current
                .settings
                .apply_patch(&patch)
                .map_err(|err| validation_err("patch settings", err.to_string()))?;
            write_singleton_sync(&tx, &merged, false)?;
            tx.commit()
                .map_err(|err| query_err("patch settings transaction", err))?;
            Ok(SettingsState {
                settings: merged,
                recovery: RecoveryState::none(),
            })
        })
        .await
    }

    pub async fn reset_settings(&self) -> Result<SettingsState, PersistenceError> {
        self.write_settings(Settings::default()).await
    }

    pub async fn create_snapshot(
        &self,
        draft: SnapshotDraft,
        samples: Option<SnapshotSamplesWrite>,
    ) -> Result<SnapshotRecord, PersistenceError> {
        self.run_blocking("create snapshot", move |conn| {
            let id = match draft.id {
                Some(id) => id,
                None => PersistentId::new(format!("snapshot:{}", Uuid::new_v4()))
                    .map_err(|err| validation_err("create persistent id", err.to_string()))?,
            };
            let created_at = draft.created_at.unwrap_or_else(Timestamp::now);
            let byte_length = snapshot_sample_byte_length(
                draft.channel_count as usize,
                draft.sample_count as usize,
            )
            .ok_or_else(|| {
                validation_err(
                    "create snapshot sample descriptor",
                    "snapshot byte length overflow",
                )
            })?;

            let record = SnapshotRecord {
                id,
                label: draft.label,
                device: draft.device,
                sample: SnapshotSampleDescriptor {
                    format: SNAPSHOT_SAMPLE_FORMAT.to_owned(),
                    channel_count: draft.channel_count,
                    sample_count: draft.sample_count,
                    byte_length,
                    stored: samples.is_some(),
                },
                sample_rate_hz: draft.sample_rate_hz,
                total_duration_seconds: draft.total_duration_seconds,
                pre_trigger_seconds: draft.pre_trigger_seconds,
                channel_map: draft.channel_map,
                trigger: draft.trigger,
                rt_values: draft.rt_values,
                metadata: draft.metadata,
                favorite: false,
                created_at: created_at.clone(),
                updated_at: created_at,
            };
            record
                .validate()
                .map_err(|err| validation_err("create snapshot record", err.to_string()))?;

            if let Some(ref sample_write) = samples {
                validate_samples_for_descriptor(&record.sample, sample_write)?;
            }

            let channel_map_json = serde_json::to_string(&record.channel_map)
                .map_err(|err| validation_err("encode channelMap", err.to_string()))?;
            let trigger_json = serde_json::to_string(&record.trigger)
                .map_err(|err| validation_err("encode trigger", err.to_string()))?;
            let rt_values_json = serde_json::to_string(&record.rt_values)
                .map_err(|err| validation_err("encode rtValues", err.to_string()))?;
            let metadata_json = serde_json::to_string(&record.metadata)
                .map_err(|err| validation_err("encode metadata", err.to_string()))?;

            let tx = conn
                .transaction()
                .map_err(|err| query_err("create snapshot transaction", err))?;

            tx.execute(
                "INSERT INTO snapshots (
                    id, label, device_name, channel_count, sample_count, sample_format,
                    sample_rate_hz, total_duration_seconds, pre_trigger_seconds,
                    channel_map_json, trigger_json, rt_values_json, metadata_json,
                    favorite, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
                params![
                    record.id.as_str(),
                    record.label,
                    record.device.name,
                    record.sample.channel_count,
                    record.sample.sample_count,
                    record.sample.format,
                    record.sample_rate_hz,
                    record.total_duration_seconds,
                    record.pre_trigger_seconds,
                    channel_map_json,
                    trigger_json,
                    rt_values_json,
                    metadata_json,
                    i64::from(record.favorite),
                    record.created_at.as_str(),
                    record.updated_at.as_str(),
                ],
            )
            .map_err(|err| query_err("create snapshot", err))?;

            if let Some(sample_write) = samples {
                upsert_snapshot_samples_sync(&tx, &record.id, &sample_write, &record.updated_at)?;
            }

            tx.commit()
                .map_err(|err| query_err("create snapshot transaction", err))?;

            Ok(record)
        })
        .await
    }

    pub async fn list_snapshots(
        &self,
        limit: Option<usize>,
    ) -> Result<Vec<SnapshotRecord>, PersistenceError> {
        self.run_blocking("list snapshots", move |conn| {
            let mut raw_rows = Vec::new();
            let base_sql = "SELECT
                snapshots.id, snapshots.label, snapshots.device_name,
                snapshots.channel_count, snapshots.sample_count, snapshots.sample_format,
                snapshots.sample_rate_hz, snapshots.total_duration_seconds, snapshots.pre_trigger_seconds,
                snapshots.channel_map_json, snapshots.trigger_json, snapshots.rt_values_json,
                snapshots.metadata_json, snapshots.favorite, snapshots.created_at, snapshots.updated_at,
                CASE WHEN snapshot_samples.snapshot_id IS NULL THEN 0 ELSE 1 END AS has_samples
            FROM snapshots
            LEFT JOIN snapshot_samples ON snapshot_samples.snapshot_id = snapshots.id
            ORDER BY snapshots.favorite DESC, snapshots.created_at DESC, snapshots.id DESC";

            if let Some(limit) = limit {
                let sql = format!("{base_sql} LIMIT ?1");
                let mut stmt = conn
                    .prepare(&sql)
                    .map_err(|err| query_err("list snapshots", err))?;
                let rows = stmt
                    .query_map(params![limit as i64], read_raw_snapshot_row)
                    .map_err(|err| query_err("list snapshots", err))?;
                for row in rows {
                    raw_rows.push(row.map_err(|err| query_err("list snapshots", err))?);
                }
            } else {
                let mut stmt = conn
                    .prepare(base_sql)
                    .map_err(|err| query_err("list snapshots", err))?;
                let rows = stmt
                    .query_map([], read_raw_snapshot_row)
                    .map_err(|err| query_err("list snapshots", err))?;
                for row in rows {
                    raw_rows.push(row.map_err(|err| query_err("list snapshots", err))?);
                }
            }

            let mut snapshots = Vec::with_capacity(raw_rows.len());
            let mut corrupt_ids = Vec::new();

            for raw in raw_rows {
                let id_for_drop = raw.id.clone();
                match decode_snapshot_row(raw) {
                    Ok(record) => snapshots.push(record),
                    Err(_) => {
                        if !id_for_drop.is_empty() {
                            corrupt_ids.push(id_for_drop);
                        }
                    }
                }
            }

            for id in corrupt_ids {
                conn.execute("DELETE FROM snapshots WHERE id = ?1", params![id])
                    .map_err(|err| query_err("drop corrupt snapshot", err))?;
            }

            Ok(snapshots)
        })
        .await
    }

    pub async fn get_snapshot(
        &self,
        id: PersistentId,
    ) -> Result<Option<SnapshotRecord>, PersistenceError> {
        self.run_blocking("get snapshot", move |conn| get_snapshot_sync(conn, &id))
            .await
    }

    pub async fn set_snapshot_favorite(
        &self,
        id: PersistentId,
        favorite: bool,
    ) -> Result<SnapshotRecord, PersistenceError> {
        self.run_blocking("set snapshot favorite", move |conn| {
            let current = require_snapshot_sync(conn, &id)?;
            if current.favorite == favorite {
                return Ok(current);
            }
            let updated_at = Timestamp::now();
            conn.execute(
                "UPDATE snapshots SET favorite = ?1, updated_at = ?2 WHERE id = ?3",
                params![i64::from(favorite), updated_at.as_str(), id.as_str()],
            )
            .map_err(|err| query_err("set snapshot favorite", err))?;

            let mut updated = current;
            updated.favorite = favorite;
            updated.updated_at = updated_at;
            Ok(updated)
        })
        .await
    }

    pub async fn delete_snapshot(&self, id: PersistentId) -> Result<(), PersistenceError> {
        self.run_blocking("delete snapshot", move |conn| {
            conn.execute("DELETE FROM snapshots WHERE id = ?1", params![id.as_str()])
                .map_err(|err| query_err("delete snapshot", err))?;
            Ok(())
        })
        .await
    }

    pub async fn prune_snapshots_before(
        &self,
        cutoff: Timestamp,
    ) -> Result<usize, PersistenceError> {
        self.run_blocking("prune snapshots", move |conn| {
            let deleted = conn
                .execute(
                    "DELETE FROM snapshots WHERE favorite = 0 AND created_at < ?1",
                    params![cutoff.as_str()],
                )
                .map_err(|err| query_err("prune snapshots", err))?;
            Ok(deleted)
        })
        .await
    }

    pub async fn write_snapshot_samples(
        &self,
        id: PersistentId,
        samples: SnapshotSamplesWrite,
    ) -> Result<SnapshotRecord, PersistenceError> {
        self.run_blocking("write snapshot samples", move |conn| {
            let record = require_snapshot_sync(conn, &id)?;
            validate_samples_for_descriptor(&record.sample, &samples)?;
            let updated_at = Timestamp::now();

            let tx = conn
                .transaction()
                .map_err(|err| query_err("write snapshot samples transaction", err))?;
            upsert_snapshot_samples_sync(&tx, &record.id, &samples, &updated_at)?;
            tx.execute(
                "UPDATE snapshots SET updated_at = ?1 WHERE id = ?2",
                params![updated_at.as_str(), record.id.as_str()],
            )
            .map_err(|err| query_err("touch snapshot after sample write", err))?;
            let refreshed = require_snapshot_sync(&tx, &record.id)?;
            tx.commit()
                .map_err(|err| query_err("write snapshot samples transaction", err))?;
            Ok(refreshed)
        })
        .await
    }

    pub async fn read_snapshot_samples(
        &self,
        id: PersistentId,
    ) -> Result<Option<SnapshotSampleBlob>, PersistenceError> {
        self.run_blocking("read snapshot samples", move |conn| {
            let record = require_snapshot_sync(conn, &id)?;
            let row: Option<(String, i64, Vec<u8>, String)> = conn
                .query_row(
                    "SELECT format, byte_len, data, updated_at FROM snapshot_samples WHERE snapshot_id = ?1",
                    params![record.id.as_str()],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()
                .map_err(|err| query_err("read snapshot samples", err))?;

            let Some((format, byte_len_raw, mut data, updated_at_raw)) = row else {
                return Ok(None);
            };

            let byte_len = usize::try_from(byte_len_raw).map_err(|_| {
                validation_err(
                    "decode snapshot samples",
                    format!("negative byte_len {byte_len_raw}"),
                )
            })?;
            if data.len() > byte_len {
                data.truncate(byte_len);
            }
            let updated_at = Timestamp::parse(updated_at_raw)
                .map_err(|err| validation_err("decode snapshot samples", err.to_string()))?;

            validate_samples_for_descriptor(
                &record.sample,
                &SnapshotSamplesWrite {
                    format: format.clone(),
                    data: data.clone(),
                },
            )?;

            Ok(Some(SnapshotSampleBlob {
                snapshot_id: record.id,
                format,
                channel_count: record.sample.channel_count,
                sample_count: record.sample.sample_count,
                byte_length: byte_len,
                data,
                updated_at,
            }))
        })
        .await
    }
}

fn configure_and_migrate(conn: &Connection, in_memory: bool) -> Result<(), PersistenceError> {
    conn.busy_timeout(Duration::from_millis(5_000))
        .map_err(|err| PersistenceError::Migration {
            reason: err.to_string(),
        })?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(|err| PersistenceError::Migration {
            reason: err.to_string(),
        })?;
    if !in_memory {
        conn.execute_batch("PRAGMA journal_mode = WAL;")
            .map_err(|err| PersistenceError::Migration {
                reason: err.to_string(),
            })?;
    }

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            data_json TEXT NOT NULL,
            recovery_pending INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS snapshots (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            device_name TEXT NOT NULL,
            channel_count INTEGER NOT NULL,
            sample_count INTEGER NOT NULL,
            sample_format TEXT NOT NULL,
            sample_rate_hz REAL,
            total_duration_seconds REAL NOT NULL,
            pre_trigger_seconds REAL NOT NULL,
            channel_map_json TEXT NOT NULL,
            trigger_json TEXT NOT NULL,
            rt_values_json TEXT NOT NULL,
            metadata_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS snapshots_created_at_idx
            ON snapshots(created_at DESC, id DESC);

        CREATE TABLE IF NOT EXISTS snapshot_samples (
            snapshot_id TEXT PRIMARY KEY,
            format TEXT NOT NULL,
            byte_len INTEGER NOT NULL,
            data BLOB NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (snapshot_id) REFERENCES snapshots(id) ON DELETE CASCADE
        );",
    )
    .map_err(|err| PersistenceError::Migration {
        reason: err.to_string(),
    })?;

    // Migration 2: add `favorite` column if migrating a v1 database.
    let mut has_favorite = false;
    {
        let mut stmt = conn
            .prepare("PRAGMA table_info(snapshots)")
            .map_err(|err| PersistenceError::Migration {
                reason: err.to_string(),
            })?;
        let cols = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|err| PersistenceError::Migration {
                reason: err.to_string(),
            })?;
        for col in cols {
            let name = col.map_err(|err| PersistenceError::Migration {
                reason: err.to_string(),
            })?;
            if name == "favorite" {
                has_favorite = true;
                break;
            }
        }
    }

    if !has_favorite {
        conn.execute(
            "ALTER TABLE snapshots ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|err| PersistenceError::Migration {
            reason: err.to_string(),
        })?;
    }

    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS snapshots_favorite_created_at_idx
            ON snapshots(favorite DESC, created_at DESC, id DESC);",
    )
    .map_err(|err| PersistenceError::Migration {
        reason: err.to_string(),
    })?;

    Ok(())
}

fn write_singleton_sync(
    conn: &Connection,
    settings: &Settings,
    recovery_pending: bool,
) -> Result<(), PersistenceError> {
    let data_json = serde_json::to_string(settings)
        .map_err(|err| validation_err("write settings", err.to_string()))?;
    let updated_at = Timestamp::now();
    conn.execute(
        "INSERT INTO settings (id, data_json, recovery_pending, updated_at)
         VALUES (1, ?1, ?2, ?3)
         ON CONFLICT (id) DO UPDATE SET
            data_json = excluded.data_json,
            recovery_pending = excluded.recovery_pending,
            updated_at = excluded.updated_at",
        params![data_json, i64::from(recovery_pending), updated_at.as_str()],
    )
    .map_err(|err| query_err("write settings", err))?;
    Ok(())
}

fn read_settings_sync(conn: &Connection) -> Result<SettingsState, PersistenceError> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT data_json, recovery_pending FROM settings WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|err| query_err("read settings", err))?;

    let Some((data_json, recovery_pending_raw)) = row else {
        let defaults = Settings::default();
        write_singleton_sync(conn, &defaults, false)?;
        return Ok(SettingsState {
            settings: defaults,
            recovery: RecoveryState::none(),
        });
    };

    let parsed = serde_json::from_str::<Settings>(&data_json)
        .ok()
        .and_then(|s| s.validate().ok().map(|()| s));

    match parsed {
        Some(settings) => {
            let recovery = if recovery_pending_raw != 0 {
                RecoveryState::pending(CORRUPT_SETTINGS_MESSAGE)
            } else {
                RecoveryState::none()
            };
            Ok(SettingsState { settings, recovery })
        }
        None => {
            let defaults = Settings::default();
            write_singleton_sync(conn, &defaults, true)?;
            Ok(SettingsState {
                settings: defaults,
                recovery: RecoveryState::pending(CORRUPT_SETTINGS_MESSAGE),
            })
        }
    }
}

struct RawSnapshotRow {
    id: String,
    label: String,
    device_name: String,
    channel_count: i64,
    sample_count: i64,
    sample_format: String,
    sample_rate_hz: Option<f64>,
    total_duration_seconds: f64,
    pre_trigger_seconds: f64,
    channel_map_json: String,
    trigger_json: String,
    rt_values_json: String,
    metadata_json: String,
    favorite: i64,
    created_at: String,
    updated_at: String,
    has_samples: i64,
}

fn read_raw_snapshot_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawSnapshotRow> {
    Ok(RawSnapshotRow {
        id: row.get(0)?,
        label: row.get(1)?,
        device_name: row.get(2)?,
        channel_count: row.get(3)?,
        sample_count: row.get(4)?,
        sample_format: row.get(5)?,
        sample_rate_hz: row.get(6)?,
        total_duration_seconds: row.get(7)?,
        pre_trigger_seconds: row.get(8)?,
        channel_map_json: row.get(9)?,
        trigger_json: row.get(10)?,
        rt_values_json: row.get(11)?,
        metadata_json: row.get(12)?,
        favorite: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        has_samples: row.get(16)?,
    })
}

fn decode_snapshot_row(raw: RawSnapshotRow) -> Result<SnapshotRecord, PersistenceError> {
    let op = "decode snapshot row";
    let id = PersistentId::new(raw.id).map_err(|err| validation_err(op, err.to_string()))?;
    let channel_count = u32::try_from(raw.channel_count)
        .map_err(|_| validation_err(op, format!("invalid channel_count {}", raw.channel_count)))?;
    let sample_count = u32::try_from(raw.sample_count)
        .map_err(|_| validation_err(op, format!("invalid sample_count {}", raw.sample_count)))?;
    let byte_length = snapshot_sample_byte_length(channel_count as usize, sample_count as usize)
        .ok_or_else(|| validation_err(op, "snapshot byte length overflow"))?;

    let channel_map: Vec<u32> = serde_json::from_str(&raw.channel_map_json)
        .map_err(|err| validation_err(op, format!("invalid channel_map_json: {err}")))?;
    let trigger: SnapshotTrigger = serde_json::from_str(&raw.trigger_json)
        .map_err(|err| validation_err(op, format!("invalid trigger_json: {err}")))?;
    let rt_values: Vec<f64> = serde_json::from_str(&raw.rt_values_json)
        .map_err(|err| validation_err(op, format!("invalid rt_values_json: {err}")))?;
    let metadata: JsonObject = serde_json::from_str(&raw.metadata_json)
        .map_err(|err| validation_err(op, format!("invalid metadata_json: {err}")))?;
    let created_at =
        Timestamp::parse(raw.created_at).map_err(|err| validation_err(op, err.to_string()))?;
    let updated_at =
        Timestamp::parse(raw.updated_at).map_err(|err| validation_err(op, err.to_string()))?;

    let record = SnapshotRecord {
        id,
        label: raw.label,
        device: SnapshotDeviceRef {
            name: raw.device_name,
        },
        sample: SnapshotSampleDescriptor {
            format: raw.sample_format,
            channel_count,
            sample_count,
            byte_length,
            stored: raw.has_samples != 0,
        },
        sample_rate_hz: raw.sample_rate_hz,
        total_duration_seconds: raw.total_duration_seconds,
        pre_trigger_seconds: raw.pre_trigger_seconds,
        channel_map,
        trigger,
        rt_values,
        metadata,
        favorite: raw.favorite != 0,
        created_at,
        updated_at,
    };
    record
        .validate()
        .map_err(|err| validation_err(op, err.to_string()))?;
    Ok(record)
}

fn get_snapshot_sync(
    conn: &Connection,
    id: &PersistentId,
) -> Result<Option<SnapshotRecord>, PersistenceError> {
    let raw = conn
        .query_row(
            "SELECT
                snapshots.id, snapshots.label, snapshots.device_name,
                snapshots.channel_count, snapshots.sample_count, snapshots.sample_format,
                snapshots.sample_rate_hz, snapshots.total_duration_seconds, snapshots.pre_trigger_seconds,
                snapshots.channel_map_json, snapshots.trigger_json, snapshots.rt_values_json,
                snapshots.metadata_json, snapshots.favorite, snapshots.created_at, snapshots.updated_at,
                CASE WHEN snapshot_samples.snapshot_id IS NULL THEN 0 ELSE 1 END AS has_samples
             FROM snapshots
             LEFT JOIN snapshot_samples ON snapshot_samples.snapshot_id = snapshots.id
             WHERE snapshots.id = ?1",
            params![id.as_str()],
            read_raw_snapshot_row,
        )
        .optional()
        .map_err(|err| query_err("get snapshot", err))?;

    raw.map(decode_snapshot_row).transpose()
}

fn require_snapshot_sync(
    conn: &Connection,
    id: &PersistentId,
) -> Result<SnapshotRecord, PersistenceError> {
    get_snapshot_sync(conn, id)?
        .ok_or_else(|| PersistenceError::SnapshotNotFound { id: id.clone() })
}

fn upsert_snapshot_samples_sync(
    conn: &Connection,
    snapshot_id: &PersistentId,
    samples: &SnapshotSamplesWrite,
    updated_at: &Timestamp,
) -> Result<(), PersistenceError> {
    conn.execute(
        "INSERT INTO snapshot_samples (snapshot_id, format, byte_len, data, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (snapshot_id) DO UPDATE SET
            format = excluded.format,
            byte_len = excluded.byte_len,
            data = excluded.data,
            updated_at = excluded.updated_at",
        params![
            snapshot_id.as_str(),
            samples.format,
            samples.data.len() as i64,
            samples.data,
            updated_at.as_str(),
        ],
    )
    .map_err(|err| query_err("write snapshot samples", err))?;
    Ok(())
}

fn validate_samples_for_descriptor(
    descriptor: &SnapshotSampleDescriptor,
    samples: &SnapshotSamplesWrite,
) -> Result<(), PersistenceError> {
    if samples.format != descriptor.format {
        return Err(validation_err(
            "validate snapshot samples",
            format!(
                "sample format {} does not match snapshot format {}",
                samples.format, descriptor.format
            ),
        ));
    }
    if samples.data.len() != descriptor.byte_length {
        return Err(validation_err(
            "validate snapshot samples",
            format!(
                "sample byte length {} does not match expected {}",
                samples.data.len(),
                descriptor.byte_length
            ),
        ));
    }
    Ok(())
}

fn query_err(operation: &str, err: impl std::fmt::Display) -> PersistenceError {
    PersistenceError::Query {
        operation: operation.to_owned(),
        reason: err.to_string(),
    }
}

fn validation_err(operation: &str, reason: impl Into<String>) -> PersistenceError {
    PersistenceError::Validation {
        operation: operation.to_owned(),
        reason: reason.into(),
    }
}
