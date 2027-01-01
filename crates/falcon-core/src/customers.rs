//! Customers keep their skills, interviews and files apart from each other.

use jiff::Timestamp;
use rusqlite::{OptionalExtension as _, params};

use crate::engine::Falcon;
use crate::error::{Entity, Error, Result};
use crate::store::{new_id, now, time};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Customer {
    pub id: String,
    pub name: String,
    pub created_at: Timestamp,
    pub skill_count: i64,
    /// Name of an icon, for who draws it.
    pub icon: Option<String>,
    /// Name of a colour, for who draws it.
    pub hue: Option<String>,
    pub category_id: Option<String>,
}

/// A group of customers, made by the person.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub hue: Option<String>,
}

/// How a customer or a category is called and recognised.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Look {
    pub name: String,
    pub icon: Option<String>,
    pub hue: Option<String>,
}

fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(Error::Invalid("1-80 characters / 1-80 caratteri".into()));
    }
    Ok(name)
}

impl Falcon {
    pub fn customers(&self) -> Result<Vec<Customer>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT c.*, (SELECT count(*) FROM skills s WHERE s.customer_id = c.id AND s.archived_at IS NULL) AS skill_count
             FROM customers c ORDER BY c.name COLLATE NOCASE, c.id",
        )?;
        let rows = query.query_map([], |r| {
            Ok(Customer {
                id: r.get("id")?,
                name: r.get("name")?,
                created_at: time(r, "created_at")?,
                skill_count: r.get("skill_count")?,
                icon: r.get("icon")?,
                hue: r.get("hue")?,
                category_id: r.get("category_id")?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn customer(&self, id: &str) -> Result<Customer> {
        self.customers()?.into_iter().find(|c| c.id == id).ok_or(Error::NotFound(Entity::Customer))
    }

    /// The customer being worked on, if one was chosen and still exists.
    pub fn current_customer(&self) -> Result<Option<Customer>> {
        let customers = self.customers()?;
        let chosen = self.settings().customer_id;
        Ok(customers.iter().find(|c| Some(&c.id) == chosen.as_ref()).or(customers.first()).cloned())
    }

    pub fn create_customer(&self, name: &str) -> Result<Customer> {
        let (id, name) = (new_id(), valid_name(name)?);
        self.db().execute(
            "INSERT INTO customers (id, name, created_at) VALUES (?1, ?2, ?3)",
            params![id, name, now().as_millisecond()],
        )?;
        self.update_settings(|s| s.customer_id = Some(id.clone()))?;
        self.customer(&id)
    }

    pub fn select_customer(&self, id: &str) -> Result<Customer> {
        let customer = self.customer(id)?;
        self.update_settings(|s| s.customer_id = Some(customer.id.clone()))?;
        Ok(customer)
    }

    pub fn rename_customer(&self, id: &str, name: &str) -> Result<()> {
        let changed =
            self.db().execute("UPDATE customers SET name = ?2 WHERE id = ?1", params![id, valid_name(name)?])?;
        if changed == 0 { Err(Error::NotFound(Entity::Customer)) } else { Ok(()) }
    }

    /// Changes name, icon, colour and category in one go.
    pub fn change_customer(&self, id: &str, look: &Look, category_id: Option<&str>) -> Result<()> {
        let changed = self.db().execute(
            "UPDATE customers SET name = ?2, icon = ?3, hue = ?4, category_id = ?5 WHERE id = ?1",
            params![id, valid_name(&look.name)?, look.icon, look.hue, category_id],
        );
        match changed {
            Ok(0) => Err(Error::NotFound(Entity::Customer)),
            Ok(_) => Ok(()),
            // The category was deleted meanwhile.
            Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation => {
                Err(Error::NotFound(Entity::Category))
            }
            Err(e) => Err(e.into()),
        }
    }

    pub fn categories(&self) -> Result<Vec<Category>> {
        let db = self.db();
        let mut query =
            db.prepare_cached("SELECT id, name, icon, hue FROM categories ORDER BY name COLLATE NOCASE, id")?;
        let rows = query
            .query_map([], |r| Ok(Category { id: r.get(0)?, name: r.get(1)?, icon: r.get(2)?, hue: r.get(3)? }))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn create_category(&self, look: &Look) -> Result<Category> {
        let (id, name) = (new_id(), valid_name(&look.name)?.to_owned());
        self.db().execute(
            "INSERT INTO categories (id, name, icon, hue, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, name, look.icon, look.hue, now().as_millisecond()],
        )?;
        Ok(Category { id, name, icon: look.icon.clone(), hue: look.hue.clone() })
    }

    pub fn change_category(&self, id: &str, look: &Look) -> Result<()> {
        let changed = self.db().execute(
            "UPDATE categories SET name = ?2, icon = ?3, hue = ?4 WHERE id = ?1",
            params![id, valid_name(&look.name)?, look.icon, look.hue],
        )?;
        if changed == 0 { Err(Error::NotFound(Entity::Category)) } else { Ok(()) }
    }

    /// Deletes a category. Its customers stay, without one.
    pub fn delete_category(&self, id: &str) -> Result<()> {
        let changed = self.db().execute("DELETE FROM categories WHERE id = ?1", [id])?;
        if changed == 0 { Err(Error::NotFound(Entity::Category)) } else { Ok(()) }
    }

    /// Deletes a customer with every skill, interview and file it owns.
    pub fn delete_customer(&self, id: &str) -> Result<()> {
        let found =
            self.db().query_row("DELETE FROM customers WHERE id = ?1 RETURNING id", [id], |_| Ok(())).optional()?;
        found.ok_or(Error::NotFound(Entity::Customer))?;
        self.remove_files(id)
    }

    /// Removes a directory of the archive. `relative` is always built from ids, never from user text.
    pub(crate) fn remove_files(&self, relative: &str) -> Result<()> {
        match std::fs::remove_dir_all(self.home().files().join(relative)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
}
