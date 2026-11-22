//! The browser runs the same panels as the terminal. Every program the
//! terminal is tested with (the component gallery, the prompt's own examples
//! and the component sheet) is opened through the real `dugix host` panel
//! route; every node it returns must have a browser renderer, and every
//! control is driven once through the same session API the terminal uses.

use dugix_core::app::App;
use dugix_core::db::Db;
use dugix_core::host::{HostConfig, HostServer};
use dugix_core::space::Space;
use serde_json::{Value, json};

const WEB_PANELS: &str = include_str!("../../../../web/src/LivePanel.tsx");

fn corpus() -> Vec<(String, String)> {
    let mut programs: Vec<(String, String)> = super::gallery_tests::PANELS
        .iter()
        .enumerate()
        .map(|(index, source)| (format!("gallery #{index}"), (*source).to_string()))
        .collect();
    for (index, example) in dugix_core::interactive::INSTRUCTIONS
        .split("```dugix-ui\n")
        .skip(1)
        .enumerate()
    {
        let source = example.split("\n```").next().unwrap_or_default();
        programs.push((format!("prompt example #{index}"), source.to_string()));
    }
    let sheet: Value = serde_json::from_str(include_str!(
        "../../../../web/prototypes/interactive/component-sheet.json"
    ))
    .unwrap();
    for case in sheet["cases"].as_array().unwrap() {
        programs.push((
            format!("component sheet {}", case["id"].as_str().unwrap()),
            case["source"].as_str().unwrap().to_string(),
        ));
    }
    programs
}

fn walk<'a>(nodes: &'a [Value], out: &mut Vec<&'a Value>) {
    for node in nodes {
        out.push(node);
        for key in ["children"] {
            if let Some(children) = node[key].as_array() {
                walk(children, out);
            }
        }
        if let Some(items) = node["items"].as_array() {
            for item in items {
                if let Some(children) = item["children"].as_array() {
                    walk(children, out);
                }
            }
        }
    }
}

/// One interaction per control, shaped exactly as the browser sends it.
fn interactions(node: &Value) -> Vec<Value> {
    let i = node["i"].clone();
    let first = |key: &str| node[key].as_array().and_then(|list| list.first()).cloned();
    match node["type"].as_str().unwrap_or_default() {
        "buttons" => (0..node["items"].as_array().map_or(0, Vec::len))
            .map(|item| json!({ "op": "button", "node": i, "item": item }))
            .collect(),
        "toggle" => vec![json!({ "op": "toggle", "key": node["key"] })],
        "checklist" => node["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| json!({ "op": "toggle", "key": item["key"] }))
            .collect(),
        "input" => vec![json!({ "op": "input", "key": node["key"], "value": "Ada" })],
        "editor" => vec![json!({ "op": "code", "node": i, "value": "print(1)" })],
        "select" => vec![json!({ "op": "select", "node": i, "value": node["options"][1] })],
        "stepper" => vec![
            json!({ "op": "step", "node": i, "forward": true }),
            json!({ "op": "step", "node": i, "forward": false }),
        ],
        "slider" => vec![json!({ "op": "slide", "node": i, "fraction": 0.5 })],
        "rating" => vec![json!({ "op": "rate", "node": i, "value": 4 })],
        "tabs" => vec![
            json!({ "op": "tab", "node": i, "index": node["labels"].as_array().map_or(1, Vec::len) - 1 }),
        ],
        "accordion" => vec![json!({ "op": "section", "node": i, "index": 0 })],
        "tree" => node["items"]
            .as_array()
            .unwrap()
            .iter()
            .position(|item| item["parent"] == true)
            .map(|index| vec![json!({ "op": "section", "node": i, "index": index })])
            .unwrap_or_default(),
        "choice" => vec![json!({ "op": "choose", "node": i, "option": 0 })],
        "quiz" => vec![
            json!({ "op": "reveal", "node": i }),
            json!({ "op": "question", "node": i, "index": node["count"].as_u64().unwrap_or(1).saturating_sub(1) }),
        ],
        "code" => vec![json!({ "op": "copy", "node": i })],
        "form" if node["valid"] == true => vec![json!({ "op": "submit", "node": i })],
        "table" => {
            let mut ops = Vec::new();
            if node["selectable"] == true && first("rows").is_some() {
                ops.push(json!({ "op": "row", "node": i, "row": first("rows").unwrap()["index"] }));
            }
            if node["sortable"] == true {
                ops.push(json!({ "op": "sort", "node": i, "column": 0 }));
            }
            if node["paged"] == true {
                ops.push(json!({ "op": "page", "node": i, "forward": true }));
            }
            if node["search"] == true {
                ops.push(json!({ "op": "search", "node": i, "query": "a" }));
            }
            ops
        }
        "canvas" => node["shapes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|shape| shape["action"] == true)
            .take(1)
            .map(|shape| json!({ "op": "shape", "node": i, "shape": shape["shape"] }))
            .collect(),
        _ => Vec::new(),
    }
}

#[tokio::test]
async fn every_terminal_panel_program_runs_through_the_browser_panel_route() {
    let root = std::env::temp_dir().join(format!("dugix-web-parity-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("spaces")).unwrap();
    let app = App::new(Db::open_in_memory().unwrap(), Some("k"), Space { root });
    let session = app
        .db
        .create_session("panels", "model", &app.active_space.id, "chat")
        .unwrap();
    let mut server = HostServer::bind(app, HostConfig::new(0, "secret"))
        .await
        .unwrap();
    let url = format!("http://{}/v1/console/panel", server.local_addr());
    let client = reqwest::Client::new();
    let post = |body: Value| {
        let request = client.post(&url).bearer_auth("secret").json(&body).send();
        async move {
            let response = request.await.unwrap();
            let status = response.status();
            let value: Value = response.json().await.unwrap();
            assert!(status.is_success(), "{status}: {value}");
            value
        }
    };
    let (mut types, mut nodes_seen, mut actions) = (std::collections::BTreeSet::new(), 0, 0);
    for (index, (name, program)) in corpus().into_iter().enumerate() {
        let id = format!("panel-{index}");
        let view = post(json!({ "op": "open", "id": id, "program": program, "session_id": session.id, "occurrence": index })).await;
        assert_eq!(view["error"], "", "{name} failed to open: {view}");
        let mut all = Vec::new();
        walk(view["nodes"].as_array().unwrap(), &mut all);
        assert!(!all.is_empty(), "{name} rendered no nodes");
        let mut controls = Vec::new();
        for node in &all {
            let kind = node["type"].as_str().unwrap().to_string();
            assert!(
                WEB_PANELS.contains(&format!("type() === \"{kind}\"")),
                "{name}: node {kind} has no browser renderer"
            );
            types.insert(kind);
            controls.extend(interactions(node));
        }
        nodes_seen += all.len();
        for mut control in controls {
            control["id"] = json!(id);
            let op = control["op"].as_str().unwrap().to_string();
            let after = post(control.clone()).await;
            let error = after["error"].as_str().unwrap_or_default();
            // Typed values may be rejected by the program's own validation;
            // anything else must succeed exactly as it does in the terminal.
            assert!(
                error.is_empty() || matches!(op.as_str(), "input" | "code" | "button" | "shape"),
                "{name}: {control} failed: {error}"
            );
            assert!(after["nodes"].is_array(), "{name}: {control} lost the view");
            actions += 1;
        }
        post(json!({ "op": "close", "id": id })).await;
    }
    println!(
        "{nodes_seen} nodes of {} types, {actions} interactions",
        types.len()
    );
    // The corpus exercises every node family the language has.
    for kind in dugix_core::interactive::NODE_TYPES.split(", ") {
        assert!(
            types.contains(kind),
            "no program in the corpus renders {kind}"
        );
    }
    server.shutdown().await;
}
