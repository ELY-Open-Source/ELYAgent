//! What a send that fails leaves behind.

use std::fs;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::json;

use super::disk::{MAIN, META, canonical};
use super::Sessions;
use crate::agents::Settings;
use crate::protocol::Attach;
use crate::store::{Kind, Status, Thread};

/// T70 (V-T118): a start whose thread append fails after session.json took the message, and whose restore fails too, keeps the message's images for the restart.
#[tokio::test]
async fn a_failed_start_that_cannot_be_put_back_keeps_its_images() {
    let root = crate::repo_tmp("prop-unrestored");
    let id = format!("{:032x}", 1);
    let home = root.join(&id);
    fs::create_dir(&home).unwrap();
    Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Status { status: Status::Waiting, turn: None }]).unwrap();
    let body = json!({"id": id, "dir": canonical(&root).unwrap(), "agent": "stub", "title": "t", "status": "waiting", "created": 1, "active": 1});
    fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
    let sessions = Sessions::open(&root, Settings::default()).unwrap();
    {
        let mut live = sessions.lock();
        let s = live.get_mut(&id).unwrap();
        let meta = home.join(META);
        s.thread.refuse_next(move || {
            fs::rename(&meta, meta.with_extension("taken")).unwrap();
            fs::create_dir_all(meta.join("blocked")).unwrap();
        });
    }
    let png = STANDARD.encode(b"\x89PNG\r\n\x1a\n");
    let got = sessions.send(&id, "look".into(), vec![Attach::Image { mime: "image/png".into(), data: png, name: Some("a.png".into()) }], false);
    let kept: Vec<_> = fs::read_dir(home.join("attachments")).map(|d| d.map(|e| e.unwrap().file_name()).collect()).unwrap_or_default();
    let taken: serde_json::Value = serde_json::from_slice(&fs::read(home.join(META).with_extension("taken")).unwrap()).unwrap();
    drop(sessions);
    fs::remove_dir_all(&root).unwrap();
    assert!(got.as_ref().is_err_and(|e| e.to_string().contains("attachments are kept")), "{got:?}");
    assert_eq!(kept.len(), 1, "the image session.json lists was removed");
    assert_eq!(taken["pending"][0]["files"].as_array().map(Vec::len), Some(1), "{taken}");
}

/// T229: however the save of a sent message and the one that puts session.json back fail, during a turn or between two, a message reported as failed leaves neither text nor image behind once put back, and else keeps the image of the message still listed; no restart runs it.
#[tokio::test]
async fn a_failed_send_keeps_its_image_exactly_while_session_json_may_list_it() {
    for running in [false, true] {
        for faults in [vec![false], vec![true], vec![true, true], vec![true, false], vec![false, false]] {
            let what = format!("running {running}, faults {faults:?}");
            let root = crate::repo_tmp("prop-send-faults");
            let id = format!("{:032x}", 1);
            let home = root.join(&id);
            fs::create_dir(&home).unwrap();
            Thread::open(&home.join(MAIN)).unwrap().append_all(vec![Kind::Status { status: Status::Waiting, turn: None }]).unwrap();
            let body = json!({"id": id, "dir": canonical(&root).unwrap(), "agent": "stub", "title": "t", "titled": true, "status": "waiting", "created": 1, "active": 1, "turns": 1});
            fs::write(home.join(META), serde_json::to_vec(&body).unwrap()).unwrap();
            let sessions = Sessions::open(&root, Settings::default()).unwrap();
            if running {
                sessions.lock().get_mut(&id).unwrap().meta.status = Status::Running;
            }
            super::disk::FAULTS.set(faults.clone().into());
            let png = STANDARD.encode(b"\x89PNG\r\n\x1a\n");
            let got = sessions.send(&id, "look".into(), vec![Attach::Image { mime: "image/png".into(), data: png, name: Some("a.png".into()) }], false);
            super::disk::FAULTS.take();
            let kept = fs::read_dir(home.join("attachments")).map_or(0, Iterator::count);
            let saved: serde_json::Value = serde_json::from_slice(&fs::read(home.join(META)).unwrap()).unwrap();
            let listed = saved["queue"].as_array().or(saved["pending"].as_array()).map_or(0, Vec::len);
            drop(sessions);
            // The turn that ran meanwhile is not what this is about.
            let again = Sessions::open(&root, Settings::default()).unwrap();
            let after = again.meta(&id).unwrap();
            drop(again);
            fs::remove_dir_all(&root).unwrap();
            let put_back = faults.len() == 1;
            assert!(got.as_ref().is_err_and(|e| e.to_string().contains("attachments are kept") != put_back), "{what}: {got:?}");
            assert_eq!(kept, usize::from(!put_back), "{what}");
            assert_eq!(listed, usize::from(faults == [true, false]), "{what}: {saved}");
            assert_eq!((after.status, after.run.resume, after.queue.len()), (Status::Waiting, false, listed), "{what}");
        }
    }
}
