#![allow(clippy::unwrap_used)]
//! Customers with a face, and an archive that changes folder.

use std::fs;

use falcon_core::{Destination, Entity, Error, Falcon, Home, KeySource, Look, Provider, use_folder};

fn look(name: &str, icon: &str, hue: &str) -> Look {
    Look { name: name.into(), icon: Some(icon.into()), hue: Some(hue.into()) }
}

#[test]
fn customers_have_a_face_and_a_category() {
    let dir = tempfile::tempdir().unwrap();
    let falcon = Falcon::open(Home::at(dir.path())).unwrap();
    let rossi = falcon.create_customer("Rossi").unwrap();
    assert_eq!((rossi.icon.clone(), rossi.category_id.clone()), (None, None));
    let logistics = falcon.create_category(&look("Logistica", "truck", "apricot")).unwrap();
    falcon.change_customer(&rossi.id, &look("Rossi Trasporti", "route", "sage"), Some(&logistics.id)).unwrap();
    let rossi = falcon.customer(&rossi.id).unwrap();
    assert_eq!(
        (rossi.name.as_str(), rossi.icon.as_deref(), rossi.hue.as_deref()),
        ("Rossi Trasporti", Some("route"), Some("sage"))
    );
    assert_eq!(rossi.category_id.as_deref(), Some(logistics.id.as_str()));

    assert!(matches!(
        falcon.change_customer(&rossi.id, &look("Rossi", "route", "sage"), Some("nothing")),
        Err(Error::NotFound(Entity::Category))
    ));
    assert!(falcon.create_category(&look("  ", "truck", "sky")).is_err());
    falcon.change_category(&logistics.id, &look("Trasporti", "package", "sky")).unwrap();
    assert_eq!(falcon.categories().unwrap()[0].name, "Trasporti");
    falcon.delete_category(&logistics.id).unwrap();
    assert_eq!(falcon.customer(&rossi.id).unwrap().category_id, None, "the customer stays");
}

#[test]
fn the_archive_moves_with_everything_and_the_old_one_goes_later() {
    if std::env::var_os("ANTHROPIC_API_KEY").is_some() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let usual = dir.path().join("usual");
    let falcon = Falcon::open(Home::from_usual(&usual)).unwrap();
    let rossi = falcon.create_customer("Rossi").unwrap();
    falcon.set_key(Provider::Anthropic, Some("sk-ant-secret-1234")).unwrap();
    assert_eq!(falcon.key_hint(Provider::Anthropic).as_deref(), Some("…1234"));
    fs::create_dir_all(usual.join("files").join(&rossi.id)).unwrap();
    fs::write(usual.join("files").join(&rossi.id).join("a.txt"), "ciao").unwrap();
    fs::create_dir_all(usual.join("webview")).unwrap();

    // A folder with other things in it gets one of its own.
    let documents = dir.path().join("documents");
    fs::create_dir_all(&documents).unwrap();
    fs::write(documents.join("letter.txt"), "").unwrap();
    let Destination::Empty(to) = falcon.destination(&documents).unwrap() else { panic!() };
    assert_eq!(to, documents.join("Falcon"));
    assert!(matches!(falcon.destination(&usual), Err(Error::SameFolder)));

    let moved = falcon.move_archive(&to).unwrap();
    drop(falcon);
    assert_eq!(moved.home().root(), to);
    assert_eq!(moved.customers().unwrap()[0].name, "Rossi");
    assert_eq!(fs::read_to_string(to.join("files").join(&rossi.id).join("a.txt")).unwrap(), "ciao");
    assert_eq!(moved.key_source(Provider::Anthropic), Some(KeySource::Stored), "the key follows");
    assert!(usual.join("falcon.db").is_file(), "nothing is deleted before the next start");
    drop(moved);

    let again = Falcon::open(Home::from_usual(&usual)).unwrap();
    assert_eq!(again.home().root(), to);
    again.forget_leftover().unwrap();
    assert!(!usual.join("falcon.db").exists() && !usual.join("files").exists() && !usual.join("keys.json").exists());
    assert!(usual.join("webview").is_dir(), "what is not the archive stays");
    assert!(documents.join("letter.txt").is_file());

    // And back, in the same session it came from.
    let Destination::Empty(back) = again.destination(&usual).unwrap() else { panic!() };
    let home = again.move_archive(&back).unwrap();
    assert_eq!((home.home().root(), home.home().is_moved()), (usual.as_path(), false));
    assert_eq!(home.customers().unwrap().len(), 1);
}

#[test]
fn a_drive_that_is_not_there_does_not_become_an_empty_archive() {
    let dir = tempfile::tempdir().unwrap();
    let usual = dir.path().join("usual");
    let falcon = Falcon::open(Home::from_usual(&usual)).unwrap();
    falcon.create_customer("Rossi").unwrap();
    let drive = dir.path().join("drive");
    drop(falcon.move_archive(&drive).unwrap());
    fs::rename(&drive, dir.path().join("unplugged")).unwrap();
    let home = Home::from_usual(&usual);
    assert!(matches!(Falcon::open(home.clone()), Err(Error::ArchiveMissing(_))));
    assert!(!drive.exists());
    assert!(matches!(use_folder(&home, dir.path()), Err(Error::ArchiveMissing(_))), "not any folder will do");
    // The person finds it again elsewhere.
    let found = Falcon::open(use_folder(&home, &dir.path().join("unplugged")).unwrap()).unwrap();
    assert_eq!(found.customers().unwrap().len(), 1);
}

#[test]
fn a_folder_with_an_archive_is_opened_and_not_written_over() {
    let dir = tempfile::tempdir().unwrap();
    let other = dir.path().join("other");
    Falcon::open(Home::at(&other)).unwrap().create_customer("Bianchi").unwrap();
    let usual = dir.path().join("usual");
    let falcon = Falcon::open(Home::from_usual(&usual)).unwrap();
    falcon.create_customer("Rossi").unwrap();
    assert_eq!(falcon.destination(&other).unwrap(), Destination::Archive(other.clone()));
    assert!(falcon.move_archive(&other).is_err());
    let opened = falcon.open_archive(&other).unwrap();
    assert_eq!(opened.customers().unwrap()[0].name, "Bianchi");
    opened.forget_leftover().unwrap();
    assert!(usual.join("falcon.db").is_file(), "the first archive is still there");
}

#[test]
fn a_fixed_archive_does_not_move() {
    let dir = tempfile::tempdir().unwrap();
    let falcon = Falcon::open(Home::at(dir.path().join("a"))).unwrap();
    assert!(matches!(falcon.move_archive(&dir.path().join("b")), Err(Error::FixedArchive)));
}
