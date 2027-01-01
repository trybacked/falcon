//! The SQLite archive.

use std::path::Path;
use std::time::Duration;

use jiff::Timestamp;
use rusqlite::{Connection, Row};

use crate::error::Result;

const MIGRATIONS: &[&str] =
    &[include_str!("../migrations/0001_archive.sql"), include_str!("../migrations/0002_categories.sql")];

/// Opens the archive, creating or upgrading it. Several programs can use it together.
pub(crate) fn open(path: &Path) -> Result<Connection> {
    prepare(Connection::open(path)?)
}

fn prepare(mut db: Connection) -> Result<Connection> {
    db.busy_timeout(Duration::from_secs(10))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let applied: usize = tx.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?.try_into().unwrap_or(0);
    for (n, migration) in MIGRATIONS.iter().enumerate().skip(applied) {
        tx.execute_batch(migration)?;
        tx.pragma_update(None, "user_version", n as i64 + 1)?;
    }
    tx.commit()?;
    Ok(db)
}

pub(crate) fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

pub(crate) fn now() -> Timestamp {
    Timestamp::now()
}

pub(crate) fn time(row: &Row<'_>, column: &str) -> rusqlite::Result<Timestamp> {
    let ms: i64 = row.get(column)?;
    Ok(Timestamp::from_millisecond(ms).unwrap_or(Timestamp::UNIX_EPOCH))
}

/// Stores an enum by its serde name.
macro_rules! text_enum {
    ($(#[$meta:meta])* $vis:vis enum $name:ident { $($(#[$vmeta:meta])* $variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
        $vis enum $name { $($(#[$vmeta])* #[serde(rename = $text)] $variant),+ }

        impl $name {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
        }
        impl rusqlite::types::ToSql for $name {
            fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
                Ok(self.as_str().into())
            }
        }
        impl rusqlite::types::FromSql for $name {
            fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
                match value.as_str()? {
                    $($text => Ok(Self::$variant),)+
                    _ => Err(rusqlite::types::FromSqlError::InvalidType),
                }
            }
        }
    };
}
pub(crate) use text_enum;

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn opening_twice_applies_migrations_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("falcon.db");
        drop(open(&path).unwrap());
        let db = open(&path).unwrap();
        let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(version, MIGRATIONS.len() as i64);
    }

    #[test]
    fn an_archive_made_before_categories_keeps_its_customers() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(MIGRATIONS[0]).unwrap();
        db.pragma_update(None, "user_version", 1).unwrap();
        db.execute("INSERT INTO customers VALUES ('c', 'Rossi', 0)", []).unwrap();
        db = prepare(db).unwrap();
        let kept: (String, Option<String>) =
            db.query_row("SELECT name, category_id FROM customers", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(kept, ("Rossi".into(), None));
    }

    #[test]
    fn a_published_version_never_changes() {
        let db = prepare(Connection::open_in_memory().unwrap()).unwrap();
        db.execute_batch(
            "INSERT INTO customers (id, name, created_at) VALUES ('c', 'Rossi', 0);
             PRAGMA foreign_keys = OFF;
             INSERT INTO skill_versions VALUES ('s', 1, '{}', 'hash', 'Luca', 0, NULL);",
        )
        .unwrap();
        assert!(db.execute("UPDATE skill_versions SET content = 'other'", []).is_err());
    }
}
