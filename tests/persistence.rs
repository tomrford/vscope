#![allow(clippy::expect_used)]

use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use vscope::model::{
    JsonObject, PersistentId, SNAPSHOT_SAMPLE_FORMAT, SettingsPatch, SnapshotDeviceRef,
    SnapshotDraft, SnapshotSamplesWrite, SnapshotTrigger, Theme, Timestamp, TriggerMode,
};
use vscope::persistence::Persistence;

fn temp_db_path(tag: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    std::env::temp_dir().join(format!("vscope-{tag}-{nanos}.sqlite"))
}

fn sample_draft(id: &str, label: &str, created_at: &str) -> SnapshotDraft {
    SnapshotDraft {
        id: Some(PersistentId::new(id).expect("id")),
        label: label.to_owned(),
        device: SnapshotDeviceRef {
            name: "scope-1".to_owned(),
        },
        channel_count: 2,
        sample_count: 4,
        sample_rate_hz: Some(10_000.0),
        total_duration_seconds: 0.0004,
        pre_trigger_seconds: 0.0001,
        channel_map: vec![0, 1],
        trigger: SnapshotTrigger {
            threshold: 0.5,
            channel: 0,
            mode: TriggerMode::Rising,
        },
        rt_values: vec![1.0, 2.0],
        metadata: JsonObject::new(),
        created_at: Some(Timestamp::parse(created_at).expect("ts")),
    }
}

#[tokio::test]
async fn settings_seed_corrupt_recovery_and_patch() {
    let path = temp_db_path("settings");
    let store = Persistence::open(&path).expect("open");

    let initial = store.read_settings().await.expect("seed defaults");
    assert!(!initial.recovery.pending);
    assert_eq!(initial.settings.network.port, 5174);

    // Corrupt settings JSON directly on disk and verify recovery flag trips.
    {
        let conn = Connection::open(&path).expect("raw conn");
        conn.execute(
            "UPDATE settings SET data_json = '{not json' WHERE id = 1",
            [],
        )
        .expect("corrupt");
    }

    let recovered = store.read_settings().await.expect("recover");
    assert!(recovered.recovery.pending);
    assert_eq!(recovered.settings.theme, Theme::System);

    // Patch clears recovery flag and persists update.
    let patched = store
        .patch_settings(SettingsPatch {
            theme: Some(Theme::Dark),
            ..SettingsPatch::default()
        })
        .await
        .expect("patch");
    assert!(!patched.recovery.pending);
    assert_eq!(patched.settings.theme, Theme::Dark);

    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = std::fs::remove_file(path.with_extension("sqlite-shm"));
}

#[tokio::test]
async fn migrates_v1_schema_prunes_non_favorites_and_drops_corrupt_rows() {
    let path = temp_db_path("v1-migrate");

    // Seed a legacy v1 database (no `favorite` column on `snapshots`).
    {
        let conn = Connection::open(&path).expect("raw v1");
        conn.execute_batch(
            "CREATE TABLE settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                data_json TEXT NOT NULL,
                recovery_pending INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE snapshots (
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
            CREATE TABLE snapshot_samples (
                snapshot_id TEXT PRIMARY KEY,
                format TEXT NOT NULL,
                byte_len INTEGER NOT NULL,
                data BLOB NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (snapshot_id) REFERENCES snapshots(id) ON DELETE CASCADE
            );
            INSERT INTO snapshots VALUES (
                'snapshot:legacy', 'legacy', 'scope-1', 2, 4, 'f32le-interleaved-v1',
                10000.0, 0.0004, 0.0001, '[0,1]',
                '{\"threshold\":0.5,\"channel\":0,\"mode\":\"rising\"}',
                '[1.0]', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
            );",
        )
        .expect("seed v1");
    }

    let store = Persistence::open(&path).expect("open migrated");

    // Create two more snapshots with samples; mark the old legacy one as favorite.
    let bytes = vec![0u8; 2 * 4 * 4];
    let samples = SnapshotSamplesWrite {
        format: SNAPSHOT_SAMPLE_FORMAT.to_owned(),
        data: bytes.clone(),
    };

    let old_non_fav = store
        .create_snapshot(
            sample_draft("snapshot:old", "old", "2026-01-02T00:00:00.000Z"),
            Some(samples.clone()),
        )
        .await
        .expect("create old");
    let recent = store
        .create_snapshot(
            sample_draft("snapshot:new", "new", "2026-07-01T00:00:00.000Z"),
            Some(samples),
        )
        .await
        .expect("create new");

    let legacy_id = PersistentId::new("snapshot:legacy").expect("id");
    store
        .set_snapshot_favorite(legacy_id.clone(), true)
        .await
        .expect("favorite legacy");

    // Insert a corrupt snapshot row directly to verify list_snapshots drops it safely.
    {
        let conn = Connection::open(&path).expect("raw conn");
        conn.execute(
            "INSERT INTO snapshots VALUES (
                'snapshot:corrupt', 'bad', 'scope-1', 2, 4, 'f32le-interleaved-v1',
                10000.0, 0.0004, 0.0001, 'not-json', '{}', '[]', '{}',
                '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 0
            )",
            [],
        )
        .expect("insert corrupt");
    }

    // Prune everything before 2026-05-01: old non-fav is deleted, favorite legacy survives.
    let cutoff = Timestamp::parse("2026-05-01T00:00:00.000Z").expect("cutoff");
    let pruned = store.prune_snapshots_before(cutoff).await.expect("prune");
    assert_eq!(pruned, 1);

    let list = store.list_snapshots(None).await.expect("list");
    let ids: Vec<&str> = list.iter().map(|s| s.id.as_str()).collect();
    // Favorites sort first, then newest created_at.
    assert_eq!(ids, vec!["snapshot:legacy", "snapshot:new"]);
    assert!(
        store
            .get_snapshot(old_non_fav.id)
            .await
            .expect("get")
            .is_none()
    );

    let blob = store
        .read_snapshot_samples(recent.id)
        .await
        .expect("read samples")
        .expect("samples present");
    assert_eq!(blob.data, bytes);

    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = std::fs::remove_file(path.with_extension("sqlite-shm"));
}
