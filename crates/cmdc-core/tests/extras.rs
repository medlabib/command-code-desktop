//! Integration tests for the Antigravity-class additions: attachments in the
//! context builder, @-mention resolution, session fork/compact.

use cmdc_core::context::{build_context, resolve_mentions};
use cmdc_core::sessions::{compact_history, SessionStore};
use serde_json::json;

fn tmp(prefix: &str) -> (String, std::path::PathBuf) {
    let dir = cmdc_core::jsutil::test_dir(prefix);
    std::fs::create_dir_all(&dir).unwrap();
    (dir.display().to_string(), dir)
}

#[test]
fn attachments_are_included_but_sensitive_files_are_excluded() {
    let (root, dir) = tmp("ctx-att");
    std::fs::write(dir.join("a.txt"), "hello attachment").unwrap();
    let snapshot = json!({
        "attachments": [
            { "path": "a.txt", "content": "hello attachment" },
            { "path": ".env", "content": "SECRET=1" }
        ]
    });
    let built = build_context(&root, "look", Some(&snapshot), &[], None, 32_000);
    let secs = built.inspect["sections"].as_array().unwrap();
    assert!(secs
        .iter()
        .any(|s| s["kind"] == "attachment" && s["title"] == "a.txt"));
    assert!(built.inspect["excluded"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["path"] == ".env"));
    assert_eq!(built.attachments.len(), 1);
    assert_eq!(built.attachments[0]["path"], json!("a.txt"));
    assert_eq!(built.attachments[0]["content"], json!("hello attachment"));
    assert!(!built.system.contains("SECRET=1"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mentions_resolve_exact_and_fuzzy_paths() {
    let (root, dir) = tmp("ctx-mentions");
    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::write(dir.join("src").join("widget.rs"), "fn widget() {}").unwrap();
    std::fs::write(dir.join("notes.txt"), "notes").unwrap();
    let m = resolve_mentions(
        &root,
        "look at @notes.txt and @widget please; mail me at bob@example.com",
    );
    let paths: Vec<&str> = m.iter().map(|(p, _)| p.as_str()).collect();
    assert!(paths.contains(&"notes.txt"));
    assert!(
        paths.contains(&"src/widget.rs"),
        "fuzzy fallback: {:?}",
        paths
    );
    assert!(
        !paths.iter().any(|p| p.contains("example.com")),
        "emails are not mentions"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn session_fork_and_compact_preserve_summary() {
    let (root, dir) = tmp("sess-fork");
    let mut store = SessionStore::load(&root);
    let sid = store
        .new_session(&root, "Original", "agent", Some("m"), None, None, None)
        .id
        .clone();
    for i in 0..8 {
        store.append_message(
            &sid,
            if i % 2 == 0 { "user" } else { "assistant" },
            &format!("message {}", i),
            Default::default(),
        );
    }
    let forked = store.fork(&root, &sid).expect("fork");
    assert_eq!(forked.parent_id.as_deref(), Some(sid.as_str()));
    assert_eq!(forked.messages.len(), 8);
    assert!(forked.title.starts_with("Fork of "));
    assert_eq!(
        store.get(&sid).unwrap().messages.len(),
        8,
        "source untouched"
    );

    let (removed, kept) = store.compact(&root, &sid, 3).unwrap();
    assert_eq!((removed, kept), (5, 3));
    let s = store.get(&sid).unwrap();
    assert_eq!(s.messages.len(), 3);
    assert!(s
        .summary
        .as_ref()
        .map(|x| x["text"].as_str().unwrap_or("").contains("message 0"))
        .unwrap_or(false));
    let hist = compact_history(s, 3);
    assert!(
        hist[0].role == "system"
            && hist[0]
                .content
                .starts_with("Summary of earlier conversation:")
    );
    assert!(hist[0].content.contains("message 0"));
    assert_eq!(hist.len(), 4, "summary + 3 tail messages");
    // another message after compaction keeps the summary in the model view
    store.append_message(&sid, "user", "next question", Default::default());
    let s2 = store.get(&sid).unwrap();
    let hist2 = compact_history(s2, 3);
    assert!(hist2[0]
        .content
        .starts_with("Summary of earlier conversation:"));
    assert!(hist2[0].content.contains("message 0"));

    // reload from disk: both sessions and the summary survive
    let reloaded = SessionStore::load(&root);
    assert!(reloaded.get(&sid).unwrap().summary.is_some());
    assert!(reloaded.get(&forked.id).is_some());
    let _ = std::fs::remove_dir_all(&dir);
}
