use super::*;

#[test]
fn with_creds_configures_all_backends_and_announces_loading_once() {
    let saved = config::SavedCreds {
        keys: std::collections::HashMap::from([
            (BackendTag::OpenAi, "sk-openai-test".into()),
            (BackendTag::Mistral, "mistral-test".into()),
        ]),
        ..Default::default()
    };
    let mut app = App::with_creds(Db::open_in_memory().unwrap(), test_space(), saved);
    let root = app.space.root.clone();
    assert_eq!(
        app.backends.configured_tags(),
        [BackendTag::OpenAi, BackendTag::Mistral]
    );
    assert_eq!(app.saved.key(BackendTag::OpenAi), Some("sk-openai-test"));
    assert_eq!(app.saved.key(BackendTag::Mistral), Some("mistral-test"));
    assert_eq!(app.index.embedding_model, "openai:text-embedding-3-small");
    let mut loading = 0;
    while let Some(event) = app.pop_pending_event() {
        if let AppEvent::Status(status) = event
            && status.starts_with("loading models…")
        {
            loading += 1;
        }
    }
    assert_eq!(loading, 1);
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn codex_refresh_does_nothing_for_unexpired_credentials() {
    let saved = config::SavedCreds {
        codex: Some(config::CodexCredentials {
            access: "codex-test-access".into(),
            refresh: "codex-test-refresh".into(),
            expires: Utc::now().timestamp_millis() + 3_600_000,
            account_id: "test-account".into(),
        }),
        ..Default::default()
    };
    let mut app = App::with_creds(Db::open_in_memory().unwrap(), test_space(), saved);
    let root = app.space.root.clone();
    app.refresh_codex_in_background();
    assert!(app.codex_refresh_rx.is_none());
    assert_eq!(
        app.saved.codex.as_ref().unwrap().access,
        "codex-test-access"
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn codex_refresh_failure_reports_login_hint_and_keeps_stored_credentials() {
    let saved = config::SavedCreds {
        codex: Some(config::CodexCredentials {
            access: "stored-codex-access".into(),
            refresh: "stored-codex-refresh".into(),
            expires: 0,
            account_id: "test-account".into(),
        }),
        ..Default::default()
    };
    let mut app = App::with_creds(Db::open_in_memory().unwrap(), test_space(), saved);
    let root = app.space.root.clone();
    while app.pop_pending_event().is_some() {}
    let (tx, rx) = mpsc::unbounded_channel();
    app.codex_refresh_rx = Some(rx);
    tx.send(Err("offline".into())).unwrap();
    let event = app.next_event().await;
    assert!(matches!(event, AppEvent::Status(status) if status ==
        "Codex sign-in could not refresh (offline) — run /login and pick Codex"));
    assert!(app.codex_refresh_rx.is_none());
    let creds = app.saved.codex.as_ref().unwrap();
    assert_eq!(creds.access, "stored-codex-access");
    assert_eq!(creds.refresh, "stored-codex-refresh");
    assert_eq!(creds.expires, 0);
    assert!(app.backends.configured(BackendTag::Codex));
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn agent_restores_workspaces_from_both_legacy_modes() {
    let mut app = app_with_key();
    assert_eq!(app.work_mode, WorkMode::Chat);
    let workspace = test_space().root;
    std::fs::create_dir_all(&workspace).unwrap();
    let session = app
        .db
        .create_session("bound workspace", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.switch_to_session_by_id(&session.id).unwrap();
    app.run_command(&format!("agent {}", workspace.display()))
        .unwrap();
    for legacy in ["agent", "auto"] {
        app.db
            .set_session_workspace_mode(&session.id, legacy)
            .unwrap();
        app.new_session();
        assert_eq!(app.work_mode, WorkMode::Chat);
        app.switch_to_session_by_id(&session.id).unwrap();
        assert_eq!(app.work_mode, WorkMode::Agent);
        assert_eq!(
            app.workspace.as_ref().unwrap().root(),
            workspace.canonicalize().unwrap()
        );
        assert!(app.toolbox.defs().iter().any(|tool| tool.name == "fs"));
        assert!(app.mode_note_text().contains("- Mode: agent · workspace "));
    }
    std::fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn resumed_agent_chat_updates_approval_instructions_once_without_rewriting_history() {
    let mut app = app_with_key();
    let root = test_space().root;
    std::fs::create_dir_all(&root).unwrap();
    let session = app
        .db
        .create_session("legacy agent", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.switch_to_session_by_id(&session.id).unwrap();
    app.run_command(&format!("agent {}", root.display()))
        .unwrap();
    let root = root.canonicalize().unwrap();
    let legacy = "The user approves every change and command.";
    app.push_note(
        &session.id,
        "mode",
        serde_json::json!({
            "mode": "agent", "workspace": root, "text": legacy,
        })
        .to_string(),
    )
    .unwrap();
    app.switch_to_session_by_id(&session.id).unwrap();
    app.note_mode_change(&session.id).unwrap();
    app.note_mode_change(&session.id).unwrap();
    assert_eq!(app.messages.len(), 2);
    assert_eq!(
        App::mode_note_message(&app.messages[0]).as_deref(),
        Some(legacy)
    );
    assert!(
        App::mode_note_message(&app.messages[1])
            .unwrap()
            .contains("approved automatically")
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn agent_mode_uses_auto_approvals_for_new_sessions() {
    let mut app = app_with_key();
    let data = app.space.root.clone();
    let workspace = test_space().root;
    std::fs::create_dir_all(&workspace).unwrap();
    app.saved.agent.allow = vec!["fs write approved".into()];
    app.run_command(&format!("agent {}", workspace.display()))
        .unwrap();
    assert!(app.session.is_none());
    app.current_model = Some("a/one".into());
    app.send_message("make the approved change".into()).unwrap();
    let id = app.session.as_ref().unwrap().id.clone();
    app.stop_stream().unwrap();
    let (result, _) = app
        .toolbox
        .run(
            "fs",
            r#"{"action":"write","path":"approved","content":"ok"}"#,
        )
        .await;
    assert!(result.starts_with("wrote approved"), "{result}");
    let recorded = Db::open(&app.space.db_path()).unwrap();
    let rows = recorded.decisions(&id).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].verdict, "allow");
    assert_eq!(rows[0].by, "rules");
    assert!(recorded.decisions("").unwrap().is_empty());
    drop(recorded);
    drop(app);
    std::fs::remove_dir_all(data).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn one_time_requests_ignore_and_do_not_create_session_grants() {
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = ChannelApprover::new(sender);
    let request = ApprovalRequest {
        tool: "fs".into(),
        class: None,
        detail: None,
        action: "delete".into(),
        summary: "delete file".into(),
        allow_session: false,
    };
    for _ in 0..2 {
        let (decision, ()) = tokio::join!(approver.request(request.clone()), async {
            let (shown, reply) = receiver.recv().await.unwrap();
            assert!(!shown.allow_session);
            reply.send(Decision::AllowForSession).unwrap();
        });
        assert_eq!(decision, Decision::Allow);
    }
    assert!(approver.allowed.lock().unwrap().is_empty());
}

fn approval_test_app() -> (App, std::path::PathBuf) {
    let mut app = app_with_key();
    let workspace = test_space().root;
    std::fs::create_dir_all(&workspace).unwrap();
    app.interactive_approvals = true;
    app.saved.agent.decider = Some(crate::config::ModelDecider::Rules);
    app.run_command(&format!("agent {}", workspace.display()))
        .unwrap();
    while app.pop_pending_event().is_some() {}
    (app, workspace)
}

#[tokio::test]
async fn installed_approver_round_trip_writes_only_after_the_approval_command() {
    let (mut app, workspace) = approval_test_app();
    let root = app.space.root.clone();
    let path = workspace.join("approved");
    let toolbox = Arc::clone(&app.toolbox);
    let call = tokio::spawn(async move {
        toolbox
            .run(
                "fs",
                r#"{"action":"write","path":"approved","content":"allowed"}"#,
            )
            .await
    });
    let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
        .await
        .unwrap();
    assert!(matches!(event, AppEvent::Status(status) if status == "approval needed · fs write"));
    assert_eq!(
        app.approvals.pending_request.as_ref().unwrap(),
        &ApprovalRequest {
            tool: "fs".into(),
            class: Some("write in workspace".into()),
            detail: None,
            action: "write".into(),
            summary: "write approved (+1 −0)\ndiff --git aa/workspace/approved bb/workspace/approved\nindex e69de29..3f30d00 100644\n--- aa/workspace/approved\n+++ bb/workspace/approved\n@@ -0,0 +1 @@\n+allowed\n\\ No newline at end of file".into(),
            allow_session: true,
        }
    );
    assert!(app.approvals.pending.is_some());
    assert!(!path.exists());
    app.execute(AppCommand::Approve {
        decision: Decision::Allow,
    })
    .unwrap();
    assert!(app.approvals.pending.is_none());
    assert!(app.approvals.pending_request.is_none());
    let (result, status) = call.await.unwrap();
    assert!(result.starts_with("wrote approved"), "{result}");
    assert_ne!(status, "blocked");
    assert_eq!(std::fs::read_to_string(path).unwrap(), "allowed");
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn installed_session_grants_reset_on_refresh_and_mode_switches() {
    let (mut app, workspace) = approval_test_app();
    let root = app.space.root.clone();
    for reset_mode in [false, true] {
        let toolbox = Arc::clone(&app.toolbox);
        let call = tokio::spawn(async move {
            toolbox
                .run(
                    "fs",
                    r#"{"action":"write","path":"first","content":"allowed"}"#,
                )
                .await
        });
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
            .await
            .unwrap();
        assert!(
            matches!(event, AppEvent::Status(status) if status == "approval needed · fs write")
        );
        app.execute(AppCommand::Approve {
            decision: Decision::AllowForSession,
        })
        .unwrap();
        assert_ne!(call.await.unwrap().1, "blocked");
        let (result, status) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            app.toolbox.run(
                "fs",
                r#"{"action":"write","path":"second","content":"allowed"}"#,
            ),
        )
        .await
        .unwrap();
        assert!(result.starts_with("wrote second"), "{result}");
        assert_ne!(status, "blocked");
        let toolbox = Arc::clone(&app.toolbox);
        let delete = tokio::spawn(async move {
            toolbox
                .run("fs", r#"{"action":"delete","path":"first"}"#)
                .await
        });
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
            .await
            .unwrap();
        assert!(
            matches!(event, AppEvent::Status(status) if status == "approval needed · fs delete")
        );
        app.execute(AppCommand::Approve {
            decision: Decision::Deny,
        })
        .unwrap();
        assert_eq!(delete.await.unwrap().1, "blocked");
        assert!(workspace.join("first").exists());
        if reset_mode {
            app.run_command("chat").unwrap();
            assert!(app.approvals.rx.is_some());
            app.run_command(&format!("agent {}", workspace.display()))
                .unwrap();
            while app.pop_pending_event().is_some() {}
            let toolbox = Arc::clone(&app.toolbox);
            let regrant = tokio::spawn(async move {
                toolbox
                    .run(
                        "fs",
                        r#"{"action":"write","path":"regrant","content":"denied"}"#,
                    )
                    .await
            });
            let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
                .await
                .unwrap();
            assert!(
                matches!(event, AppEvent::Status(status) if status == "approval needed · fs write"),
                "a grant made before /chat must not carry over"
            );
            app.execute(AppCommand::Approve {
                decision: Decision::Deny,
            })
            .unwrap();
            assert_eq!(regrant.await.unwrap().1, "blocked");
            assert!(!workspace.join("regrant").exists());
        } else {
            app.refresh_toolbox();
        }
        while app.pop_pending_event().is_some() {}
    }
    let toolbox = Arc::clone(&app.toolbox);
    let call = tokio::spawn(async move {
        toolbox
            .run(
                "fs",
                r#"{"action":"write","path":"third","content":"denied"}"#,
            )
            .await
    });
    let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
        .await
        .unwrap();
    assert!(matches!(event, AppEvent::Status(status) if status == "approval needed · fs write"));
    app.execute(AppCommand::Approve {
        decision: Decision::Deny,
    })
    .unwrap();
    assert_eq!(call.await.unwrap().1, "blocked");
    assert!(!workspace.join("third").exists());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn dropped_tool_call_clears_the_pending_approval_in_next_event() {
    let (mut app, workspace) = approval_test_app();
    let root = app.space.root.clone();
    let toolbox = Arc::clone(&app.toolbox);
    let call = tokio::spawn(async move {
        toolbox
            .run(
                "fs",
                r#"{"action":"write","path":"cancelled","content":"no"}"#,
            )
            .await
    });
    let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
        .await
        .unwrap();
    assert!(matches!(event, AppEvent::Status(status) if status == "approval needed · fs write"));
    call.abort();
    assert!(call.await.unwrap_err().is_cancelled());
    let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
        .await
        .unwrap();
    assert!(matches!(event, AppEvent::Status(status) if status == "approval cancelled"));
    assert!(app.approvals.pending.is_none());
    assert!(app.approvals.pending_request.is_none());
    assert!(!workspace.join("cancelled").exists());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn finishing_or_cancelling_chat_clears_its_pending_approval() {
    for cancel in [false, true] {
        let (mut app, workspace) = approval_test_app();
        let root = app.space.root.clone();
        let session = app
            .db
            .create_session("approval", "a/one", &app.active_space.id, "chat")
            .unwrap();
        app.session = Some(session.clone());
        let toolbox = Arc::clone(&app.toolbox);
        let call = tokio::spawn(async move {
            toolbox
                .run(
                    "fs",
                    r#"{"action":"write","path":"cancelled","content":"no"}"#,
                )
                .await
        });
        app.chat_tasks.insert(
            1,
            ChatTask {
                id: 1,
                session_id: session.id,
                session_title: session.title,
                space_id: app.active_space.id.clone(),
                model: "a/one".into(),
                model_id: "a/one".into(),
                backend: BackendTag::OpenRouter,
                incognito: false,
                buffer: String::new(),
                thinking: String::new(),
                tool_status: None,
                running_tools: Vec::new(),
                usage: None,
                usage_row_id: None,
                started: std::time::Instant::now(),
                thinking_idx: 0,
                spinner_color: SpinnerColor::Green,
                abort: call.abort_handle(),
            },
        );
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
            .await
            .unwrap();
        assert!(
            matches!(event, AppEvent::Status(status) if status == "approval needed · fs write")
        );
        if cancel {
            app.cancel_chat_task(1).unwrap();
            assert!(call.await.unwrap_err().is_cancelled());
        } else {
            app.on_chat_event(1, StreamEvent::Done).unwrap();
            assert_eq!(call.await.unwrap().1, "blocked");
        }
        assert!(app.approvals.pending.is_none());
        assert!(app.approvals.pending_request.is_none());
        assert!(!workspace.join("cancelled").exists());
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[tokio::test]
async fn channel_approver_remembers_only_the_requested_action_for_its_session() {
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = ChannelApprover::new(sender);
    let request = ApprovalRequest {
        tool: "fs".into(),
        class: None,
        detail: None,
        action: "edit".into(),
        summary: "edit file".into(),
        allow_session: true,
    };
    let mut calls = 0;
    let (decision, ()) = tokio::join!(approver.request(request.clone()), async {
        let (shown, reply) = receiver.recv().await.unwrap();
        calls += 1;
        assert_eq!(shown, request);
        reply.send(Decision::AllowForSession).unwrap();
    });
    assert_eq!(decision, Decision::AllowForSession);
    assert_eq!(approver.request(request.clone()).await, Decision::Allow);
    assert!(receiver.try_recv().is_err());
    let different = ApprovalRequest {
        action: "delete".into(),
        ..request.clone()
    };
    let (decision, ()) = tokio::join!(approver.request(different.clone()), async {
        let (shown, reply) = receiver.recv().await.unwrap();
        calls += 1;
        assert_eq!(shown, different);
        reply.send(Decision::Deny).unwrap();
    });
    assert_eq!(decision, Decision::Deny);
    assert_eq!(calls, 2);
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let fresh = ChannelApprover::new(sender);
    let (decision, ()) = tokio::join!(fresh.request(request.clone()), async {
        let (shown, reply) = receiver.recv().await.unwrap();
        assert_eq!(shown, request);
        reply.send(Decision::Deny).unwrap();
    });
    assert_eq!(decision, Decision::Deny);
}

#[tokio::test]
async fn approval_command_answers_a_pending_channel_request() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    assert!(!app.interactive_approvals);
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = ChannelApprover::new(sender);
    let request = ApprovalRequest {
        tool: "shell".into(),
        class: None,
        detail: None,
        action: "run".into(),
        summary: "$ true".into(),
        allow_session: true,
    };
    for answer in [Decision::Allow, Decision::Allow, Decision::Deny] {
        let (decision, ()) = tokio::join!(approver.request(request.clone()), async {
            let (shown, reply) = receiver.recv().await.unwrap();
            assert_eq!(shown, request);
            app.approvals.pending = Some(reply);
            app.execute(AppCommand::Approve { decision: answer })
                .unwrap();
            assert!(app.approvals.pending.is_none());
        });
        assert_eq!(decision, answer);
    }
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn channel_approver_denies_closed_channels_and_cancels_with_the_caller() {
    let request = ApprovalRequest {
        tool: "fs".into(),
        class: None,
        detail: None,
        action: "write".into(),
        summary: "write file".into(),
        allow_session: true,
    };
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = Arc::new(ChannelApprover::new(sender));
    let caller = tokio::spawn({
        let approver = Arc::clone(&approver);
        let request = request.clone();
        async move { approver.request(request).await }
    });
    let (_, mut reply) = receiver.recv().await.unwrap();
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    reply.closed().await;
    assert!(reply.is_closed());
    drop(receiver);
    assert_eq!(approver.request(request).await, Decision::Deny);
}

#[test]
fn model_profile_caps_local_tool_replay_without_changing_hosted_or_stored_results() {
    let result = format!("HEAD:{}:TAIL", "界".repeat(7_990));
    for backend in [BackendTag::OpenRouter, BackendTag::Local] {
        let mut app = app_with_key();
        let root = app.space.root.clone();
        app.models[0].backend = backend;
        app.models[0].context_length = Some(8_000);
        let model = composite_id(&app.models[0]);
        app.current_model = Some(model.clone());
        app.saved.local = Some(toml::from_str("provider = 'ollama'").unwrap());
        let session = app
            .db
            .create_session("profile", &model, &app.active_space.id, "chat")
            .unwrap();
        for id in ["first", "duplicate"] {
            app.db
                .add_tool_call_message(
                    &session.id,
                    &serde_json::json!({
                        "id": id, "name": "test", "arguments": "{}", "result": result,
                    })
                    .to_string(),
                )
                .unwrap();
        }
        app.messages = app.db.load_messages(&session.id).unwrap();
        app.session = Some(session.clone());
        let history = app.build_history();
        let tools: Vec<_> = history
            .iter()
            .filter(|message| message.role == "tool")
            .collect();
        assert_eq!(tools.len(), 2);
        if backend == BackendTag::OpenRouter {
            assert_eq!(tools[0].content, result);
        } else {
            assert!(tools[0].content.starts_with("HEAD:"));
            assert!(tools[0].content.ends_with(":TAIL"));
            assert!(tools[0].content.contains(" characters omitted] …\n"));
            assert!(tools[0].content.chars().count() <= 4_000);
            assert_eq!(
                tools[0].content,
                crate::tools::cap_head_tail(&result, 4_000)
            );
        }
        assert_eq!(
            tools[1].content,
            crate::tools::tool_result_unchanged_note("test", "{}")
        );
        let seeded = crate::provider::seed_tool_result_dedup(&history);
        assert_eq!(seeded[&("test".into(), "{}".into())], tools[0].content);
        for message in app.db.load_messages(&session.id).unwrap() {
            let row: serde_json::Value = serde_json::from_str(&message.content).unwrap();
            assert_eq!(row["result"], result);
        }
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
    }
}

fn test_space() -> Space {
    Space {
        root: std::env::temp_dir().join(format!("dugix-test-{}", uuid::Uuid::new_v4())),
    }
}

#[test]
fn training_is_off_by_default_and_never_in_incognito() {
    let mut app = App::new(Db::open_in_memory().unwrap(), None, test_space());
    let root = app.space.root.clone();
    let key = format!("training:{}", app.active_space.id);
    assert!(!app.training_enabled());
    app.db.set_setting(&key, "on").unwrap();
    assert!(app.training_enabled());
    app.incognito = true;
    assert!(!app.training_enabled());
    app.run_command("training off").unwrap();
    assert!(app.last_status().contains("incognito"));
    assert!(
        app.db
            .load_settings()
            .unwrap()
            .contains(&(key, "on".into()))
    );
    app.incognito = false;
    assert!(app.training_enabled());
    app.active_space = app.db.create_space("other").unwrap();
    assert!(!app.training_enabled());
    assert!(!app.space.traces_dir().exists());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn training_command_toggles_and_persists_locally() {
    let space = test_space();
    std::fs::create_dir_all(&space.root).unwrap();
    let root = space.root.clone();
    let db_path = space.db_path();
    let mut app = App::new(Db::open(&db_path).unwrap(), None, space);
    assert_eq!(
        app.parse_command("training").unwrap(),
        AppCommand::SetTraining { on: None }
    );
    assert_eq!(
        app.parse_command("training on").unwrap(),
        AppCommand::SetTraining { on: Some(true) }
    );
    assert_eq!(
        app.parse_command("training off").unwrap(),
        AppCommand::SetTraining { on: Some(false) }
    );
    assert!(app.parse_command("training invalid").is_err());
    app.run_command("training").unwrap();
    assert!(app.training_enabled());
    let status = app.last_status();
    assert!(status.contains(&app.space.traces_dir().display().to_string()));
    assert!(status.contains("secrets are scrubbed"));
    let key = format!("training:{}", app.active_space.id);
    assert!(Db::setting_is_local(&key));
    let scope: String = app
        .db
        .conn_for_test()
        .query_row(
            "SELECT scope FROM app_settings WHERE key = ?1",
            [&key],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(scope, "local");
    assert!(!app.space.traces_dir().exists());
    drop(app);
    let mut app = App::new(
        Db::open(&db_path).unwrap(),
        None,
        Space { root: root.clone() },
    );
    assert!(app.training_enabled());
    app.run_command("training").unwrap();
    assert!(!app.training_enabled());
    assert!(
        app.db
            .load_settings()
            .unwrap()
            .contains(&(key, "off".into()))
    );
    app.run_command("training on").unwrap();
    assert!(app.training_enabled());
    app.run_command("training off").unwrap();
    assert!(!app.training_enabled());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn start_stream_sets_trace_context_only_when_training_is_on() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let session = app
        .db
        .create_session("chat", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.session = Some(session.clone());
    app.settings.temperature = Some(0.5);
    let params = app.chat_params(Some("low".into()), BackendTag::OpenRouter);
    assert!(params.trace.is_none());
    assert!(app.trace_store.is_none());
    assert!(app.last_turn.is_none());
    app.run_command("training on").unwrap();
    let params = app.chat_params(Some("low".into()), BackendTag::OpenRouter);
    assert_eq!(params.temperature, Some(0.5));
    assert_eq!(params.reasoning_effort.as_deref(), Some("low"));
    assert!(params.prompt_cache_key.is_some());
    let context = params.trace.unwrap();
    assert_eq!(context.session_id, session.id);
    assert_eq!(context.space_id, app.active_space.id);
    assert_eq!(context.backend, "OpenRouter");
    assert_eq!(
        uuid::Uuid::parse_str(&context.turn_id)
            .unwrap()
            .get_version_num(),
        4
    );
    assert_eq!(app.last_turn, Some((session.id, context.turn_id.clone())));
    assert!(std::sync::Arc::ptr_eq(
        &context.store,
        app.trace_store.as_ref().unwrap()
    ));
    let next = app.chat_params(None, BackendTag::Local).trace.unwrap();
    assert_ne!(context.turn_id, next.turn_id);
    assert_eq!(next.backend, "Local");
    assert!(std::sync::Arc::ptr_eq(&context.store, &next.store));
    app.incognito = true;
    assert!(
        app.chat_params(None, BackendTag::OpenRouter)
            .trace
            .is_none()
    );
    app.incognito = false;
    app.run_command("training off").unwrap();
    assert!(
        app.chat_params(None, BackendTag::OpenRouter)
            .trace
            .is_none()
    );
    drop(next);
    drop(context);
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn local_backend_discovers_models_and_uses_the_session_model() {
    let mut app = App::new(Db::open_in_memory().unwrap(), None, test_space());
    app.saved.local = Some(crate::provider::local::LocalConfig {
        provider: crate::provider::local::LocalRuntime::Mlx,
        endpoint: None,
        list_command: Some(vec![
            "/usr/bin/printf".into(),
            "mlx-community/test-model\\n".into(),
        ]),
        memory_budget_mb: None,
        context_length: None,
        kv_cache_q8: false,
        parallel_tool_calls: None,
        tier: None,
    });
    app.rebuild_all_backends();
    assert!(app.backends.configured(BackendTag::Local));
    assert!(!app.backends.configured(BackendTag::OpenAi));
    app.fetch_models();
    let result = app.models_rx.as_mut().unwrap().recv().await;
    app.on_models_result(result);
    assert_eq!(app.models.len(), 1);
    assert_eq!(
        composite_id(&app.models[0]),
        "local:mlx-community/test-model"
    );
    app.current_model = Some(composite_id(&app.models[0]));
    let (provider, model) = app.session_backend().unwrap();
    assert_eq!(provider.backend_tag(), BackendTag::Local);
    assert_eq!(model, "mlx-community/test-model");
}

#[test]
fn bare_local_command_reports_the_current_runtime() {
    // Applying a runtime spec would write the user's real config file.
    let mut app = App::new(Db::open_in_memory().unwrap(), None, test_space());
    let last_status = |app: &mut App| {
        app.pending_events
            .drain(..)
            .filter_map(|event| match event {
                AppEvent::Status(s) => Some(s),
                _ => None,
            })
            .next_back()
            .unwrap()
    };
    app.execute(AppCommand::ConfigureLocal {
        spec: String::new(),
    })
    .unwrap();
    assert!(last_status(&mut app).contains("local inference is off"));
    app.saved.local = Some(crate::provider::local::LocalConfig {
        provider: crate::provider::local::LocalRuntime::Lmstudio,
        endpoint: None,
        list_command: None,
        memory_budget_mb: None,
        context_length: None,
        kv_cache_q8: false,
        parallel_tool_calls: None,
        tier: None,
    });
    app.configure_local("  ");
    let status = last_status(&mut app);
    assert!(
        status.contains("LM Studio") && status.contains("http://localhost:1234/v1"),
        "{status}"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn local_prompt_budget_warning_is_advisory_once_per_epoch_and_never_hosted() {
    // Do not yield: polling the spawned provider tasks would access the network.
    for (backend, context_length, warns) in [
        (BackendTag::Local, Some(2048), true),
        (BackendTag::OpenRouter, Some(2048), false),
        (BackendTag::Local, Some(1_000_000), false),
        (BackendTag::Local, None, false),
    ] {
        let mut app = app_with_key();
        app.models[0].backend = backend;
        app.models[0].context_length = context_length;
        let model = composite_id(&app.models[0]);
        app.current_model = Some(model.clone());
        if backend == BackendTag::Local {
            app.backends.set(
                BackendTag::Local,
                crate::provider::openrouter::OpenRouter::local("http://127.0.0.1:9/v1").unwrap(),
            );
        }
        let session = app
            .db
            .create_session("budget", &model, &app.active_space.id, "chat")
            .unwrap();
        let session_id = session.id.clone();
        app.session = Some(session);
        app.pending_events.clear();
        for (attempt, new_epoch) in [false, false, true].into_iter().enumerate() {
            if new_epoch {
                app.bump_cache_epoch();
            }
            app.start_stream().unwrap();
            assert!(app.is_streaming(), "the warning must not block the request");
            app.discard_chat_task(&session_id);
            let warnings: Vec<_> = app
                .pending_events
                .drain(..)
                .filter_map(|event| match event {
                    AppEvent::Status(text)
                        if text.starts_with("prompt + tool definitions use ~") =>
                    {
                        Some(text)
                    }
                    _ => None,
                })
                .collect();
            assert_eq!(
                warnings.len(),
                usize::from(warns && attempt != 1),
                "{backend:?} {context_length:?}, attempt {attempt}"
            );
            for warning in warnings {
                let tokens: u64 = warning
                    .strip_prefix("prompt + tool definitions use ~")
                    .unwrap()
                    .strip_suffix(" of 2048 tokens — raise [local] context_length")
                    .unwrap()
                    .parse()
                    .unwrap();
                assert!(tokens > 1024);
            }
        }
    }
}

#[test]
fn local_survey_reports_liveness_and_warns_without_stopping_anything() {
    use crate::provider::local::LocalRuntime;
    use crate::provider::serve::RuntimeStatus;

    let mut app = App::new(Db::open_in_memory().unwrap(), None, test_space());
    let statuses = |over: bool| {
        vec![
            RuntimeStatus {
                runtime: LocalRuntime::Edge0,
                endpoint: "http://localhost:8000/v1".into(),
                port: Some(8000),
                running: true,
                managed: true,
                rss_kb: Some(4300 * 1024),
                over_budget: over,
                budget_kb: Some(3000 * 1024),
            },
            RuntimeStatus {
                runtime: LocalRuntime::Ollama,
                endpoint: "http://localhost:11434/v1".into(),
                port: Some(11434),
                running: false,
                managed: false,
                rss_kb: None,
                over_budget: false,
                budget_kb: Some(3000 * 1024),
            },
        ]
    };
    let drain = |app: &mut App| {
        app.pending_events
            .drain(..)
            .filter_map(|event| match event {
                AppEvent::Status(s) => Some(s),
                _ => None,
            })
            .collect::<Vec<_>>()
    };

    let _ = drain(&mut app);
    app.local.status_announce = true;
    app.on_local_status(Some(statuses(true)));
    let lines = drain(&mut app);
    assert!(lines[0].contains("edge0 ●4.2 GB ⚠"), "{lines:?}");
    assert!(lines[0].contains("Ollama ○"), "{lines:?}");
    let warning = lines.last().unwrap();
    assert!(warning.contains("over the 2.9 GB budget"), "{warning}");
    assert!(warning.contains("/local stop edge0"), "{warning}");
    assert!(!app.local.servers.manages(LocalRuntime::Edge0));
    assert_eq!(app.local.status.len(), 2);

    app.on_local_status(Some(statuses(false)));
    assert!(drain(&mut app).is_empty());
    assert!(app.local.status_rx.is_none());
}

#[test]
fn stopping_a_server_dugix_did_not_start_is_refused() {
    use crate::provider::local::LocalRuntime;

    let mut app = App::new(Db::open_in_memory().unwrap(), None, test_space());
    let last_status = |app: &mut App| {
        app.pending_events
            .drain(..)
            .filter_map(|event| match event {
                AppEvent::Status(s) => Some(s),
                _ => None,
            })
            .next_back()
            .unwrap()
    };
    app.manage_local_server("stop", "edge0");
    let status = last_status(&mut app);
    assert!(status.contains("did not start"), "{status}");
    app.manage_local_server("start", "");
    let status = last_status(&mut app);
    assert!(status.contains("local inference is off"), "{status}");
    assert!(!app.local.servers.manages(LocalRuntime::Edge0));
}

#[test]
fn parse_topic_extracts_and_slugifies() {
    let (t, s) = parse_topic(r#"{"topic": "Rust Async Runtimes", "id": "rust async!"}"#).unwrap();
    assert_eq!(t, "Rust Async Runtimes");
    assert_eq!(s, "rust-async");
    let (t, s) =
        parse_topic("sure:\n```json\n{\"topic\":\"Hi There\",\"id\":\"hi\"}\n```").unwrap();
    assert_eq!(t, "Hi There");
    assert_eq!(s, "hi");
    assert!(parse_topic("no json here").is_none());
}

#[test]
fn code_blocks_split_by_fence_with_lang() {
    let md = "intro\n```rust\nfn a() {}\n```\ntext\n```\nplain\n```";
    let blocks = code_blocks(md);
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0].0.as_deref(), Some("rust"));
    assert_eq!(blocks[0].1, "fn a() {}\n");
    assert_eq!(blocks[1].0, None);
    assert_eq!(blocks[1].1, "plain\n");
}

#[test]
fn work_mode_commands_parse_through_the_command_seam() {
    let app = app_with_key();
    for (text, mode, root) in [
        ("agent", WorkMode::Agent, None),
        ("agent ./sub", WorkMode::Agent, Some("./sub")),
        ("agent /a directory", WorkMode::Agent, Some("/a directory")),
        ("chat", WorkMode::Chat, None),
    ] {
        let command = AppCommand::SetWorkMode {
            mode,
            root: root.map(str::to_string),
        };
        assert_eq!(app.parse_command(text).unwrap(), command);
        let wire = serde_json::to_string(&command).unwrap();
        assert_eq!(serde_json::from_str::<AppCommand>(&wire).unwrap(), command);
    }
}

#[test]
fn agent_defaults_to_cwd_and_resolves_relative_and_home_roots() {
    let mut app = app_with_key();
    let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert!(app.workspace.is_none());
    for command in ["agent", "agent ./"] {
        app.run_command(command).unwrap();
        assert_eq!(app.work_mode, WorkMode::Agent);
        assert_eq!(app.workspace.as_ref().unwrap().root(), cwd);
    }
    if let Some(home) = std::env::var_os("HOME") {
        app.run_command("agent ~").unwrap();
        assert_eq!(
            app.workspace.as_ref().unwrap().root(),
            std::path::PathBuf::from(home).canonicalize().unwrap()
        );
    }
}

#[test]
fn invalid_agent_root_preserves_the_mode_binding_and_cache_epoch() {
    let mut app = app_with_key();
    app.run_command("agent .").unwrap();
    let root = app.workspace.as_ref().unwrap().root().to_path_buf();
    let epoch = app.cache_epoch;
    let session = app
        .db
        .create_session("bound", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.switch_to_session_by_id(&session.id).unwrap();
    app.run_command("agent .").unwrap();
    let missing = app.space.root.join("missing");
    let bound_epoch = app.cache_epoch;
    app.run_command(&format!("agent {}", missing.display()))
        .unwrap();
    assert_eq!(app.work_mode, WorkMode::Agent);
    assert_eq!(app.workspace.as_ref().unwrap().root(), root);
    assert_eq!(app.db.session_workspace(&session.id), Some(root));
    assert_eq!(app.cache_epoch, bound_epoch);
    assert_eq!(bound_epoch, epoch, "a mode change keeps the cached prompt");
    assert!(app.last_status().contains("workspace error"));
    app.run_command("chat").unwrap();
    app.run_command(&format!("agent {}", missing.display()))
        .unwrap();
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert!(app.last_status().contains("workspace error"));
}

#[test]
fn switching_space_leaves_agent_mode() {
    let mut app = app_with_key();
    app.run_command("agent .").unwrap();
    assert_eq!(app.work_mode, WorkMode::Agent);
    let space = app.active_space.clone();
    app.set_active_space(space);
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert!(app.workspace.is_none());
    assert!(!app.toolbox.defs().iter().any(|tool| tool.name == "fs"));
}

#[test]
fn agent_refuses_data_roots_their_ancestors_and_their_contents() {
    let mut app = app_with_key();
    let data = app.space.root.clone();
    for root in [
        data.clone(),
        data.parent().unwrap().to_path_buf(),
        data.join("spaces"),
    ] {
        app.run_command(&format!("agent {}", root.display()))
            .unwrap();
        assert_eq!(app.work_mode, WorkMode::Chat);
        assert!(app.workspace.is_none());
        assert!(app.last_status().contains("data root"));
    }
}

#[tokio::test]
async fn pre_session_agent_mode_binds_on_send_and_new_sessions_start_in_chat() {
    let mut app = app_with_key();
    app.current_model = Some("a/one".into());
    let epoch = app.cache_epoch;
    app.run_command("agent .").unwrap();
    assert!(app.session.is_none());
    assert_eq!(
        app.cache_epoch, epoch,
        "a mode change keeps the cached prompt"
    );
    let root = app.workspace.as_ref().unwrap().root().to_path_buf();
    app.send_message("hello".into()).unwrap();
    let id = app.session.as_ref().unwrap().id.clone();
    assert_eq!(app.db.session_workspace(&id), Some(root.clone()));
    app.stop_stream().unwrap();
    app.new_session();
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert!(app.workspace.is_none());
    assert!(!app.toolbox.defs().iter().any(|tool| tool.name == "fs"));
    app.switch_to_session_by_id(&id).unwrap();
    assert_eq!(app.work_mode, WorkMode::Agent);
    assert_eq!(app.workspace.as_ref().unwrap().root(), root);
    let epoch = app.cache_epoch;
    app.run_command("chat").unwrap();
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert_eq!(app.session.as_ref().unwrap().id, id);
    assert!(!app.messages.is_empty());
    assert_eq!(app.db.session_workspace(&id), None);
    assert_eq!(
        app.cache_epoch, epoch,
        "leaving agent mode keeps the cached prompt"
    );
    app.switch_to_session_by_id(&id).unwrap();
    assert_eq!(app.work_mode, WorkMode::Chat);
}

#[test]
fn session_workspace_restores_after_restart_and_reports_a_deleted_directory() {
    let space = test_space();
    std::fs::create_dir_all(&space.root).unwrap();
    let data = space.root.clone();
    let workspace = test_space().root;
    std::fs::create_dir_all(&workspace).unwrap();
    let mut app = App::new(Db::open(&space.db_path()).unwrap(), None, space);
    let session = app
        .db
        .create_session("bound", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.switch_to_session_by_id(&session.id).unwrap();
    app.run_command(&format!("agent {}", workspace.display()))
        .unwrap();
    assert_eq!(app.work_mode, WorkMode::Agent);
    let canonical = workspace.canonicalize().unwrap();
    assert_eq!(
        app.db.session_workspace(&session.id),
        Some(canonical.clone())
    );
    drop(app);

    let space = Space { root: data.clone() };
    let mut app = App::new(Db::open(&space.db_path()).unwrap(), None, space);
    app.switch_to_session_by_id(&session.id).unwrap();
    assert_eq!(app.work_mode, WorkMode::Agent);
    assert_eq!(app.workspace.as_ref().unwrap().root(), canonical);
    std::fs::remove_dir_all(&workspace).unwrap();
    app.new_session();
    app.switch_to_session_by_id(&session.id).unwrap();
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert!(app.workspace.is_none());
    assert_eq!(
        app.last_status(),
        format!(
            "workspace {} is not available on this device · /agent <path> to bind another",
            canonical.display()
        )
    );
    assert!(!app.toolbox.defs().iter().any(|tool| tool.name == "fs"));
    drop(app);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn agent_is_refused_in_incognito_and_toggling_privacy_drops_workspace_tools() {
    let mut app = app_with_key();
    app.run_command("agent .").unwrap();
    assert_eq!(app.work_mode, WorkMode::Agent);
    app.toggle_incognito().unwrap();
    assert!(app.incognito);
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert!(app.workspace.is_none());
    let epoch = app.cache_epoch;
    app.run_command("agent .").unwrap();
    assert_eq!(app.work_mode, WorkMode::Chat);
    assert_eq!(app.cache_epoch, epoch);
    assert!(app.last_status().contains("not available in incognito"));
    for name in ["fs", "shell"] {
        assert!(!app.toolbox.defs().iter().any(|tool| tool.name == name));
    }
}

#[tokio::test]
async fn agent_toolbox_reads_but_gates_unapproved_mutations_and_chat_hides_workspace_tools() {
    let mut app = app_with_key();
    app.saved.agent.decider = Some(crate::config::ModelDecider::Rules);
    app.saved.agent.safe_exec = false;
    let root = test_space().root;
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("file"), "original\n").unwrap();
    for name in ["fs", "shell"] {
        assert!(!app.toolbox.defs().iter().any(|tool| tool.name == name));
    }
    app.run_command(&format!("agent {}", root.display()))
        .unwrap();
    for name in ["fs", "shell"] {
        assert!(app.toolbox.defs().iter().any(|tool| tool.name == name));
    }
    let (read, status) = app
        .toolbox
        .run("fs", r#"{"action":"read","path":"file"}"#)
        .await;
    assert!(read.contains("original"), "{read}");
    assert_ne!(status, "blocked");
    for (tool, args) in [
        (
            "fs",
            r#"{"action":"write","path":"file","content":"changed"}"#,
        ),
        ("shell", r#"{"action":"run","cmd":"touch created"}"#),
    ] {
        let (result, status) = app.toolbox.run(tool, args).await;
        assert_eq!(
            result,
            "needs approval · not available here (headless); describe the change and let the user apply it"
        );
        assert_eq!(status, "blocked");
    }
    assert_eq!(
        std::fs::read_to_string(root.join("file")).unwrap(),
        "original\n"
    );
    assert!(!root.join("created").exists());
    app.run_command("chat").unwrap();
    for name in ["fs", "shell"] {
        assert!(!app.toolbox.defs().iter().any(|tool| tool.name == name));
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn the_system_prompt_never_names_the_mode_and_the_mode_note_carries_the_agent_prompt() {
    let mut app = app_with_key();
    app.system_prompt_overlay = "user additions".into();
    let chat = app.system_prompt();
    let before = app.context_breakdown().system_tokens;
    app.run_command("agent .").unwrap();
    assert_eq!(
        app.system_prompt(),
        chat,
        "the cached prompt is the same in every mode"
    );
    assert_eq!(app.context_breakdown().system_tokens, before);
    let note = app.mode_note_text();
    assert!(note.starts_with("[The user switched this conversation to agent mode."));
    assert!(note.contains(&crate::prompts::render(crate::prompts::AGENT, &[])));
    assert!(note.contains("- Mode: agent · workspace "));
    app.run_command("chat").unwrap();
    assert_eq!(app.system_prompt(), chat);
    let note = app.mode_note_text();
    assert!(note.contains("switched this conversation to chat mode"));
    assert!(!note.contains("## Agent mode"));
}

#[test]
fn old_mode_notes_point_resumed_sessions_to_fleet_shell() {
    let mut app = app_with_key();
    app.ensure_session("old chat", "a/one".into()).unwrap();
    let id = app.session.as_ref().unwrap().id.clone();
    let saved = serde_json::json!({
        "mode": "agent",
        "workspace": "/project",
        "text": "## Agent mode\n- Use `proc` to start servers or watchers that keep running.\n- Mode: agent · workspace /project",
    });
    app.push_note(&id, "mode", saved.to_string()).unwrap();

    let history = app.build_history();
    let note = history
        .iter()
        .find(|m| m.content.starts_with("## Agent mode"))
        .unwrap();
    assert!(note.content.contains("/fleet shell <command>"));
    assert!(note.content.contains("workspace /project"));
    assert!(!note.content.contains("`proc`"));
}

#[tokio::test]
async fn a_mode_change_is_a_note_at_the_switch_and_keeps_every_earlier_request_byte() {
    let mut app = app_with_key();
    app.current_model = Some("a/one".into());
    let finish = |app: &mut App| {
        let task = app.active_chat_task().unwrap().id;
        app.on_chat_event(task, StreamEvent::Token("ok".into()))
            .unwrap();
        app.on_chat_event(task, StreamEvent::Done).unwrap();
    };
    let wire = |app: &mut App| -> Vec<(String, String)> {
        app.build_history()
            .into_iter()
            .map(|m| (m.role, m.content))
            .collect()
    };
    let roles =
        |app: &App| -> Vec<String> { app.messages.iter().map(|m| m.role.clone()).collect() };

    app.send_message("plain question".into()).unwrap();
    finish(&mut app);
    assert_eq!(
        roles(&app),
        ["user", "assistant"],
        "chat is the default: no note"
    );
    let chat_history = wire(&mut app);
    let chat_tools = app.active_prefix().unwrap().tools.len();
    let key = app.prompt_cache_key_for(&app.session.as_ref().unwrap().id.clone());

    // Chat to agent: the system prompt and every earlier message are unchanged.
    app.run_command("agent .").unwrap();
    app.run_command("chat").unwrap();
    app.run_command("agent .").unwrap();
    app.send_message("now edit the file".into()).unwrap();
    assert_eq!(
        roles(&app),
        ["user", "assistant", "mode", "user"],
        "one note, however often the mode was toggled in between"
    );
    let agent_history = wire(&mut app);
    assert_eq!(agent_history[..chat_history.len()], chat_history[..]);
    let note = &agent_history[chat_history.len()];
    assert_eq!(note.0, "user");
    assert!(note.1.contains("## Agent mode"), "{}", note.1);
    // The first agent turn adds the workspace tools: the one rebuild there is.
    let agent_tools = app.active_prefix().unwrap().tools.clone();
    assert!(agent_tools.len() > chat_tools);
    assert!(agent_tools.iter().any(|tool| tool.name == "fs"));
    let agent_key = app.prompt_cache_key_for(&app.session.as_ref().unwrap().id.clone());
    assert_ne!(agent_key, key);
    finish(&mut app);

    // From here every switch is free: same lane, same tools, same bytes.
    let before = wire(&mut app);
    for command in ["chat", "agent .", "chat"] {
        app.run_command(command).unwrap();
    }
    app.send_message("back to talking".into()).unwrap();
    let after = wire(&mut app);
    assert_eq!(after[..before.len()], before[..]);
    assert!(
        after[before.len()]
            .1
            .contains("switched this conversation to chat mode")
    );
    let prefix = app.active_prefix().unwrap();
    assert_eq!(
        serde_json::to_string(&prefix.tools).unwrap(),
        serde_json::to_string(&agent_tools).unwrap(),
        "the tool list stays, so the provider cache does"
    );
    assert_eq!(
        app.prompt_cache_key_for(&app.session.as_ref().unwrap().id.clone()),
        agent_key
    );
    // In chat mode the workspace tools are listed but refuse.
    let (refused, _) = app
        .toolbox
        .run("fs", r#"{"action":"list","path":"."}"#)
        .await;
    assert!(refused.contains("needs an agent workspace"), "{refused}");
    finish(&mut app);

    // Sending again in the same mode adds nothing.
    app.send_message("still chatting".into()).unwrap();
    assert_eq!(roles(&app).iter().filter(|role| *role == "mode").count(), 2);
    app.stop_stream().unwrap();
}

pub fn app_with_key() -> App {
    let db = Db::open_in_memory().unwrap();
    let mut a = App::new(db, Some("sk-or-test-key"), test_space());
    a.models = vec![
        Model {
            id: "a/one".into(),
            name: "One".into(),
            reasoning_efforts: Vec::new(),
            context_length: None,
            supports_images: false,
            supports_image_generation: false,
            supports_video_generation: false,
            backend: BackendTag::OpenRouter,
            pricing: None,
            aliases: Vec::new(),
        },
        Model {
            id: "b/two".into(),
            name: "Two".into(),
            reasoning_efforts: Vec::new(),
            context_length: None,
            supports_images: false,
            supports_image_generation: false,
            supports_video_generation: false,
            backend: BackendTag::OpenRouter,
            pricing: None,
            aliases: Vec::new(),
        },
    ];
    a
}

#[test]
fn no_key_rejects_message_and_points_to_login_cmd() {
    let db = Db::open_in_memory().unwrap();
    let mut a = App::new(db, None, test_space());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    assert!(a.session.is_none());
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("/login"));
}

#[test]
fn message_without_model_is_rejected() {
    let mut a = app_with_key();
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    assert!(a.session.is_none());
    let (sets, status) = a.drain_ui_events();
    assert_eq!(sets, vec!["hello".to_string()]);
    assert!(status.contains("pick a model"));
}

#[tokio::test]
async fn message_with_model_creates_session_and_streams() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello world".to_string(),
    })
    .unwrap();
    assert!(a.session.is_some());
    assert!(a.is_streaming());
    assert_eq!(a.messages.len(), 1);
    assert_eq!(a.messages[0].role, "user");
}

fn app_with_reply() -> App {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let session =
        a.db.create_session("chat", "a/one", &a.active_space.id, "chat")
            .unwrap();
    a.db.add_user_message(&session.id, "hello").unwrap();
    a.db.add_assistant_message(&session.id, "old reply", None, None, None, None, None, None)
        .unwrap();
    a.messages = a.db.load_messages(&session.id).unwrap();
    a.session = Some(session);
    a
}

#[test]
fn retry_and_regen_parse_to_the_retry_command() {
    let a = app_with_key();
    assert_eq!(a.parse_command("retry").unwrap(), AppCommand::Retry);
    assert_eq!(a.parse_command("regen").unwrap(), AppCommand::Retry);
}

#[tokio::test]
async fn retry_removes_the_last_reply_and_keeps_the_user_message() {
    let mut a = app_with_reply();
    let sid = a.session.as_ref().unwrap().id.clone();
    let replaced = a.db.reply_ids_after_last_user(&sid).unwrap();
    a.run_command("retry").unwrap();

    assert_eq!(a.messages.len(), 1);
    assert_eq!(a.messages[0].role, "user");
    assert_eq!(a.messages[0].content, "hello");
    let stored = a.db.load_messages(&sid).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].role, "user");
    assert_eq!(stored[0].content, "hello");
    let mut stmt =
        a.db.conn_for_test()
            .prepare("SELECT row_id FROM sync_tombstones WHERE table_name = 'messages'")
            .unwrap();
    let tombstones = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(tombstones, replaced);
    drop(stmt);
    assert!(a.is_streaming());
    assert!(
        a.pending_events
            .iter()
            .any(|event| matches!(event, AppEvent::HistoryInvalidated))
    );
    assert_eq!(a.build_history().last().unwrap().content, "hello");
    a.stop_stream().unwrap();
}

#[tokio::test]
async fn retry_keeps_a_skill_row() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let session =
        a.db.create_session("chat", "a/one", &a.active_space.id, "chat")
            .unwrap();
    a.db.add_skill_message(&session.id, "web-search\nsearch instructions")
        .unwrap();
    a.db.add_user_message(&session.id, "rust news").unwrap();
    a.db.add_assistant_message(&session.id, "old news", None, None, None, None, None, None)
        .unwrap();
    a.messages = a.db.load_messages(&session.id).unwrap();
    a.session = Some(session.clone());
    a.run_command("regen").unwrap();

    let stored = a.db.load_messages(&session.id).unwrap();
    for messages in [&a.messages, &stored] {
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, "skill");
        assert_eq!(messages[0].content, "web-search\nsearch instructions");
        assert_eq!(messages[1].role, "user");
        assert_eq!(messages[1].content, "rust news");
    }
    let history = a.build_history();
    assert_eq!(
        history[history.len() - 2].content,
        "The user invoked the skill 'web-search'. Follow these instructions for the rest of this conversation:\nsearch instructions"
    );
    assert_eq!(history.last().unwrap().content, "rust news");
    assert!(a.is_streaming());
    a.stop_stream().unwrap();
}

fn agent_app_with_reply() -> (App, std::path::PathBuf) {
    let mut a = app_with_reply();
    let workspace = test_space().root;
    std::fs::create_dir_all(&workspace).unwrap();
    a.run_command(&format!("agent {}", workspace.display()))
        .unwrap();
    while a.pop_pending_event().is_some() {}
    (a, workspace.canonicalize().unwrap())
}

#[tokio::test]
async fn undo_refuses_outside_agent_mode_and_while_streaming() {
    let mut a = app_with_reply();
    assert_eq!(a.parse_command("undo").unwrap(), AppCommand::Undo);
    a.run_command("undo").unwrap();
    assert!(a.last_status().contains("works in agent mode"));
    let (mut a, workspace) = agent_app_with_reply();
    let root = a.space.root.clone();
    a.run_command("undo").unwrap();
    assert!(a.last_status().contains("nothing to undo"));
    a.start_stream().unwrap();
    a.run_command("undo").unwrap();
    assert!(a.last_status().contains("still streaming"));
    a.stop_stream().unwrap();
    drop(a);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn undo_restores_the_last_agent_turn_and_retry_points_to_it() {
    let (mut a, workspace) = agent_app_with_reply();
    let root = a.space.root.clone();
    let file = workspace.join("notes");
    std::fs::write(&file, "original").unwrap();
    let mut toolbox = crate::tools::ToolBox::new(
        root.join("skills"),
        None,
        None,
        "auto".to_string(),
        Vec::new(),
        None,
        None,
        None,
    );
    toolbox.workspace.clone_from(&a.workspace);
    let session_id = a.session.as_ref().unwrap().id.clone();
    for content in ["turn one", "turn two"] {
        a.start_stream().unwrap();
        a.stop_stream().unwrap();
        toolbox
            .run("fs", r#"{"action":"read","path":"notes"}"#)
            .await;
        let args = serde_json::json!({"action": "write", "path": "notes", "content": content});
        let (result, _) = toolbox.run("fs", &args.to_string()).await;
        assert!(result.starts_with("wrote notes"), "{result}");
    }
    toolbox
        .run(
            "fs",
            r#"{"action":"write","path":"created","content":"new"}"#,
        )
        .await;
    assert!(
        root.join("checkpoints")
            .join(&session_id)
            .join("2")
            .exists()
    );

    while a.pop_pending_event().is_some() {}
    a.run_command("retry").unwrap();
    assert!(a.last_status().contains("/undo"));
    a.stop_stream().unwrap();
    assert!(
        !root
            .join("checkpoints")
            .join(&session_id)
            .join("3")
            .exists()
    );

    a.run_command("undo").unwrap();
    assert_eq!(
        a.last_status(),
        "undid 2 file changes from the last agent turn · 0 skipped (changed since) · shell commands are not undone"
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "turn one");
    assert!(!workspace.join("created").exists());
    assert!(a.workspace.as_ref().unwrap().last_read(&file).is_none());
    std::fs::write(&file, "user edit").unwrap();
    a.run_command("undo").unwrap();
    assert_eq!(
        a.last_status(),
        "undid 0 file changes from the last agent turn · 1 skipped (changed since: notes) · shell commands are not undone"
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "user edit");
    a.run_command("undo").unwrap();
    assert!(a.last_status().contains("nothing to undo"));
    drop(a);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn undo_waits_for_the_workspace_root_its_turn_changed() {
    let (mut a, root_a) = agent_app_with_reply();
    let root = a.space.root.clone();
    let root_b = test_space().root;
    std::fs::create_dir_all(&root_b).unwrap();
    let root_b = root_b.canonicalize().unwrap();
    let file = root_a.join("notes");
    std::fs::write(&file, "original").unwrap();
    let mut toolbox = crate::tools::ToolBox::new(
        root.join("skills"),
        None,
        None,
        "auto".to_string(),
        Vec::new(),
        None,
        None,
        None,
    );
    toolbox.workspace.clone_from(&a.workspace);
    a.start_stream().unwrap();
    a.stop_stream().unwrap();
    toolbox
        .run("fs", r#"{"action":"read","path":"notes"}"#)
        .await;
    let (result, _) = toolbox
        .run(
            "fs",
            r#"{"action":"write","path":"notes","content":"agent"}"#,
        )
        .await;
    assert!(result.starts_with("wrote notes"), "{result}");
    let checkpoint = root
        .join("checkpoints")
        .join(&a.session.as_ref().unwrap().id)
        .join("1");

    a.run_command(&format!("agent {}", root_b.display()))
        .unwrap();
    while a.pop_pending_event().is_some() {}
    a.run_command("undo").unwrap();
    assert_eq!(
        a.last_status(),
        format!(
            "the last agent turn changed files in {root} · switch back with /agent {root} to undo it",
            root = root_a.display()
        )
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "agent");
    assert!(checkpoint.exists());

    a.run_command(&format!("agent {}", root_a.display()))
        .unwrap();
    while a.pop_pending_event().is_some() {}
    a.run_command("undo").unwrap();
    assert!(a.last_status().starts_with("undid 1 file changes"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "original");
    assert!(!checkpoint.exists());
    drop(a);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(root_a).unwrap();
    std::fs::remove_dir_all(root_b).unwrap();
}

#[test]
fn retry_refuses_when_nothing_to_retry() {
    let mut a = app_with_key();
    a.run_command("retry").unwrap();
    assert!(a.last_status().contains("no active session"));
    assert!(a.session.is_none());
    assert!(a.messages.is_empty());
    let session =
        a.db.create_session("chat", "a/one", &a.active_space.id, "chat")
            .unwrap();
    a.session = Some(session.clone());
    for content in [None, Some("no user yet"), Some("no reply yet")] {
        match content {
            Some("no user yet") => {
                a.db.add_error_message(&session.id, "no user yet").unwrap();
            }
            Some(text) => {
                a.db.add_user_message(&session.id, text).unwrap();
            }
            None => {}
        }
        a.messages = a.db.load_messages(&session.id).unwrap();
        let changes = a.db.conn_for_test().total_changes();
        let count = a.messages.len();
        a.run_command("retry").unwrap();
        assert_eq!(a.messages.len(), count);
        assert_eq!(a.db.conn_for_test().total_changes(), changes);
        assert!(!a.is_streaming());
        assert!(
            a.pending_events
                .iter()
                .all(|event| matches!(event, AppEvent::Status(_)))
        );
        assert!(a.last_status().contains("nothing to retry"));
    }
}

#[tokio::test]
async fn retry_refuses_while_streaming() {
    let mut a = app_with_reply();
    a.start_stream().unwrap();
    let task = a.active_chat_task().unwrap().id;
    let changes = a.db.conn_for_test().total_changes();
    a.run_command("retry").unwrap();

    assert!(a.last_status().contains("still streaming"));
    assert_eq!(a.chat_task_count(), 1);
    assert_eq!(a.active_chat_task().unwrap().id, task);
    assert_eq!(a.messages.len(), 2);
    assert_eq!(a.messages.last().unwrap().content, "old reply");
    assert_eq!(a.db.conn_for_test().total_changes(), changes);
    a.stop_stream().unwrap();
}

#[test]
fn retry_refuses_swarm_and_research_sessions() {
    for (swarm_mode, kind) in [(true, "chat"), (false, "research")] {
        let mut a = app_with_reply();
        let session = a.session.as_mut().unwrap();
        session.swarm_mode = swarm_mode;
        session.kind = kind.into();
        let changes = a.db.conn_for_test().total_changes();
        a.run_command("retry").unwrap();

        assert!(a.last_status().contains("swarm or research"));
        assert!(!a.is_streaming());
        assert_eq!(a.messages.len(), 2);
        assert_eq!(a.messages.last().unwrap().content, "old reply");
        assert_eq!(a.db.conn_for_test().total_changes(), changes);
    }
}

#[tokio::test]
async fn retry_labels_the_replaced_turn_rejected() {
    let mut a = app_with_reply();
    let root = a.space.root.clone();
    a.run_command("training on").unwrap();
    let sid = a.session.as_ref().unwrap().id.clone();
    let store = std::sync::Arc::new(
        crate::trace::TraceStore::open(
            &a.space.traces_dir(),
            crate::trace::Scrubber::new(Vec::new()),
        )
        .unwrap(),
    );
    let mut step = crate::trace::TraceStep {
        session_id: sid.clone(),
        space_id: a.active_space.id.clone(),
        turn_id: "t1".into(),
        round: 0,
        model: "a/one".into(),
        backend: "OpenRouter".into(),
        system: "Be helpful.".into(),
        tools: Vec::new(),
        messages: vec![crate::provider::ChatMessage::text("user", "hello")],
        params: serde_json::json!({}),
        response: crate::trace::TraceResponse {
            content: "old reply".into(),
            reasoning: None,
            tool_calls: Vec::new(),
            finish: "stop".into(),
        },
        usage: None,
        latency_ms: 1,
        tool_results: Vec::new(),
    };
    let first = store.record_step(&step).unwrap();
    step.turn_id = "t2".into();
    let other = store.record_step(&step).unwrap();
    step.turn_id = "t1".into();
    step.round = 1;
    let second = store.record_step(&step).unwrap();
    a.trace_store = Some(store.clone());
    a.last_turn = Some((sid.clone(), "t1".into()));
    a.run_command("retry").unwrap();

    assert_eq!(
        store.steps_for_turn("t1").unwrap(),
        vec![first.clone(), second.clone()]
    );
    for id in [first, second] {
        let loaded = store.load_step(&id).unwrap();
        assert_eq!(loaded["response"]["content"], "old reply");
        assert_eq!(loaded["labels"].as_array().unwrap().len(), 1);
        assert_eq!(loaded["labels"][0]["kind"], "rejected");
        assert_eq!(loaded["labels"][0]["value"], "retry");
    }
    assert_eq!(
        store.load_step(&other).unwrap()["labels"],
        serde_json::json!([])
    );
    let (session, turn) = a.last_turn.as_ref().unwrap();
    assert_eq!(session, &sid);
    assert_ne!(turn, "t1");
    assert!(a.is_streaming());
    a.stop_stream().unwrap();
    drop(a);
    drop(store);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn retry_in_incognito_touches_no_rows() {
    let mut a = app_with_reply();
    let sid = a.session.as_ref().unwrap().id.clone();
    a.incognito = true;
    a.messages.last_mut().unwrap().content = "private reply".into();
    let changes = a.db.conn_for_test().total_changes();
    a.run_command("retry").unwrap();

    assert_eq!(a.db.conn_for_test().total_changes(), changes);
    let stored = a.db.load_messages(&sid).unwrap();
    assert_eq!(stored.len(), 2);
    assert_eq!(stored.last().unwrap().content, "old reply");
    assert_eq!(a.messages.len(), 1);
    assert_eq!(a.messages[0].role, "user");
    assert_eq!(a.messages[0].content, "hello");
    assert!(a.is_streaming());
    assert!(a.active_chat_task().unwrap().incognito);
    a.stop_stream().unwrap();
}

#[tokio::test]
async fn stream_is_tagged_with_its_origin_session() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    let sid = a.session.as_ref().unwrap().id.clone();
    assert_eq!(
        a.active_chat_task().map(|task| task.session_id.clone()),
        Some(sid)
    );
    assert!(a.viewing_stream());

    a.new_session();
    assert!(a.is_streaming());
    assert!(!a.viewing_stream());
}

#[tokio::test]
async fn background_finish_lands_in_origin_session_and_notifies() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    let origin = a.session.as_ref().unwrap().id.clone();

    a.new_session();
    a.on_stream_event(crate::provider::StreamEvent::Token("late answer".into()))
        .unwrap();
    a.on_stream_event(crate::provider::StreamEvent::Done)
        .unwrap();

    assert!(a.messages.is_empty());
    let stored = a.db.load_messages(&origin).unwrap();
    assert_eq!(stored.last().unwrap().role, "assistant");
    assert_eq!(stored.last().unwrap().content, "late answer");
    assert!(a.unread.contains(&origin));
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("response ready in"));
    assert!(a.chat_tasks.is_empty());
}

#[tokio::test]
async fn each_tool_round_keeps_its_own_thinking_and_the_reply_only_the_last() {
    use crate::provider::StreamEvent;
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    for event in [
        StreamEvent::Reasoning("plan A".into()),
        StreamEvent::Token("Let me look.".into()),
        StreamEvent::ToolCall {
            id: "call_0".into(),
            reasoning: Some("plan A".into()),
            assistant_content: Some("Let me look.".into()),
            step_start: true,
            name: "web_search".into(),
            arguments: "{}".into(),
            result: "ok".into(),
        },
        StreamEvent::Reasoning("plan B".into()),
        StreamEvent::ToolCall {
            id: "call_1".into(),
            reasoning: None,
            assistant_content: None,
            step_start: false,
            name: "web_search".into(),
            arguments: "{}".into(),
            result: "ok".into(),
        },
        StreamEvent::Reasoning("final thoughts".into()),
        StreamEvent::Token("the answer".into()),
    ] {
        a.on_stream_event(event).unwrap();
    }
    assert_eq!(a.active_streaming_text(), Some("the answer"));
    assert_eq!(a.thinking_text(), Some("final thoughts"));
    a.on_stream_event(StreamEvent::Done).unwrap();

    let rows: Vec<serde_json::Value> = a
        .messages
        .iter()
        .filter(|m| m.role == "tool_call")
        .map(|m| serde_json::from_str(&m.content).unwrap())
        .collect();
    assert_eq!(rows[0]["reasoning_content"], "plan A");
    assert_eq!(rows[0]["assistant_content"], "Let me look.");
    assert!(rows[0]["thinking"].is_null());
    assert!(rows[1]["reasoning_content"].is_null());
    assert_eq!(rows[1]["thinking"], "plan B");
    let reply = a.messages.last().unwrap();
    assert_eq!(reply.role, "assistant");
    assert_eq!(reply.content, "the answer");
    assert_eq!(reply.reasoning.as_deref(), Some("final thoughts"));
}

#[tokio::test]
async fn background_tool_call_persists_to_origin_session_only() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    let origin = a.session.as_ref().unwrap().id.clone();

    a.new_session();
    a.on_stream_event(crate::provider::StreamEvent::ToolCall {
        id: "call_0".into(),
        reasoning: None,
        assistant_content: None,
        step_start: true,
        name: "web_search".into(),
        arguments: "{}".into(),
        result: "ok".into(),
    })
    .unwrap();

    assert!(a.messages.is_empty());
    let stored = a.db.load_messages(&origin).unwrap();
    assert_eq!(stored.last().unwrap().role, "tool_call");
}

#[tokio::test]
async fn send_in_another_session_is_allowed_while_one_streams() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    a.new_session();
    a.execute(AppCommand::Send {
        text: "second message".to_string(),
    })
    .unwrap();
    assert_eq!(a.chat_task_count(), 2);
}

fn user_texts(a: &App) -> Vec<String> {
    a.messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.content.lines().last().unwrap_or_default().to_string())
        .collect()
}

fn send(a: &mut App, text: &str) {
    a.execute(AppCommand::Send {
        text: text.to_string(),
    })
    .unwrap();
}

#[tokio::test]
async fn sends_during_a_reply_queue_and_go_out_in_order_as_replies_finish() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    send(&mut a, "first");
    send(&mut a, "second");
    send(&mut a, "third");

    assert_eq!(a.chat_task_count(), 1);
    assert_eq!(a.queued_messages(), ["second", "third"]);
    let (sets, status) = a.drain_ui_events();
    assert!(sets.is_empty(), "the composer stays free: {sets:?}");
    assert!(status.contains("queued (2 waiting)"), "{status}");
    assert_eq!(user_texts(&a), ["first"]);

    let task = a.active_chat_task().unwrap().id;
    a.on_chat_event(task, StreamEvent::Token("one".into()))
        .unwrap();
    a.on_chat_event(task, StreamEvent::Done).unwrap();
    assert_eq!(a.queued_messages(), ["third"]);
    assert_eq!(user_texts(&a), ["first", "second"]);
    let next = a.active_chat_task().unwrap().id;
    assert_ne!(next, task, "the queued message started its own reply");

    a.on_chat_event(next, StreamEvent::Done).unwrap();
    assert!(a.queued_messages().is_empty());
    assert_eq!(user_texts(&a), ["first", "second", "third"]);
    a.stop_stream().unwrap();
}

#[tokio::test]
async fn a_stopped_reply_holds_the_queue_until_the_user_sends_again() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    send(&mut a, "first");
    send(&mut a, "second");
    send(&mut a, "third");
    a.stop_stream().unwrap();

    assert_eq!(a.chat_task_count(), 0, "nothing fires after a stop");
    assert_eq!(a.queued_messages(), ["second", "third"]);
    assert!(a.last_status().contains("2 queued messages held"));

    // A new message goes behind the waiting ones; the oldest is sent.
    send(&mut a, "fourth");
    assert_eq!(user_texts(&a), ["first", "second"]);
    assert_eq!(a.queued_messages(), ["third", "fourth"]);
    a.stop_stream().unwrap();

    // Enter on an empty composer sends the next one.
    assert!(a.send_next_queued().unwrap());
    assert_eq!(user_texts(&a), ["first", "second", "third"]);
    assert!(!a.send_next_queued().unwrap(), "busy again");
    a.stop_stream().unwrap();
}

#[tokio::test]
async fn queue_command_edits_drops_and_clears_waiting_messages() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.run_command("queue").unwrap();
    assert_eq!(a.last_status(), "no messages queued");
    send(&mut a, "first");
    for text in ["one", "two", "three", "four"] {
        send(&mut a, text);
    }
    a.drain_ui_events();

    a.run_command("queue").unwrap();
    assert_eq!(
        a.last_status(),
        "queued: 1. one · 2. two · 3. three · 4. four"
    );
    a.run_command("queue edit 2").unwrap();
    let (sets, _) = a.drain_ui_events();
    assert_eq!(sets, ["two"], "the message is back in the composer");
    assert_eq!(a.queued_messages(), ["one", "three", "four"]);
    a.run_command("queue edit").unwrap();
    assert_eq!(
        a.drain_ui_events().0,
        ["four"],
        "no number edits the newest"
    );
    a.run_command("queue drop 1").unwrap();
    assert_eq!(a.queued_messages(), ["three"]);
    a.run_command("queue drop 5").unwrap();
    assert!(a.last_status().contains("no queued message 5"));
    a.run_command("queue send").unwrap();
    assert!(a.last_status().contains("still streaming"));
    a.run_command("queue clear").unwrap();
    assert!(a.queued_messages().is_empty());
    assert!(a.parse_command("queue drop").is_err());

    for i in 0..=crate::app::MAX_QUEUED_MESSAGES {
        send(&mut a, &format!("m{i}"));
    }
    assert_eq!(a.queued_messages().len(), crate::app::MAX_QUEUED_MESSAGES);
    let (sets, status) = a.drain_ui_events();
    assert_eq!(
        sets.last().unwrap(),
        &format!("m{}", crate::app::MAX_QUEUED_MESSAGES)
    );
    assert!(status.contains("queue full"), "{status}");
    a.stop_stream().unwrap();
}

#[tokio::test]
async fn a_queue_belongs_to_its_conversation() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    send(&mut a, "first");
    send(&mut a, "second");
    let task = a.active_chat_task().unwrap().id;
    a.new_session();
    assert!(a.queued_messages().is_empty());

    a.on_chat_event(task, StreamEvent::Done).unwrap();
    assert_eq!(
        a.chat_task_count(),
        0,
        "never sent into another conversation"
    );
    assert_eq!(a.queued.values().next().unwrap(), &["second".to_string()]);
}

#[tokio::test]
async fn a_background_agents_report_comes_back_as_a_message_when_the_chat_is_idle() {
    use crate::subagent::BackgroundMsg;
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    send(&mut a, "first");
    let session = a.session.as_ref().unwrap().id.clone();
    let task = a.active_chat_task().unwrap().id;

    // It finishes while the reply is still being written: the report waits.
    a.background
        .insert_finished(&session, 4, "dig into the parser", "found it");
    a.on_background(BackgroundMsg::Finished {
        session_id: session.clone(),
    });
    assert_eq!(user_texts(&a), ["first"]);
    assert!(a.queued_messages().is_empty(), "still in the registry");

    a.on_chat_event(task, StreamEvent::Token("ok".into()))
        .unwrap();
    a.on_chat_event(task, StreamEvent::Done).unwrap();
    let sent = a.messages.iter().rev().find(|m| m.role == "user").unwrap();
    assert!(
        sent.content
            .ends_with("[background agent 4 finished: dig into the parser]\nfound it"),
        "{}",
        sent.content
    );
    let next = a.active_chat_task().unwrap().id;
    assert_ne!(next, task, "the report started a new turn");
    a.on_chat_event(next, StreamEvent::Token("thanks".into()))
        .unwrap();
    a.on_chat_event(next, StreamEvent::Done).unwrap();
    assert_eq!(a.chat_task_count(), 0);

    // Idle: the next report goes out at once.
    a.background
        .insert_finished(&session, 5, "second look", "also fine");
    a.on_background(BackgroundMsg::Finished {
        session_id: session.clone(),
    });
    assert_eq!(a.chat_task_count(), 1);
    assert!(
        a.messages
            .iter()
            .any(|m| m.content.contains("agent 5 finished"))
    );
    a.stop_stream().unwrap();

    // A held queue stays held: the report joins it instead of starting it.
    a.queued.insert(session.clone(), vec!["held".into()]);
    a.background.insert_finished(&session, 6, "third", "done");
    a.on_background(BackgroundMsg::Finished {
        session_id: session.clone(),
    });
    assert_eq!(a.chat_task_count(), 0);
    assert_eq!(a.queued_messages().len(), 2);
    assert!(a.queued_messages()[1].contains("agent 6 finished"));

    // Another conversation is open: it waits there, marked unread.
    a.queued.clear();
    a.new_session();
    a.background.insert_finished(&session, 7, "fourth", "done");
    a.on_background(BackgroundMsg::Finished {
        session_id: session.clone(),
    });
    assert_eq!(a.chat_task_count(), 0);
    assert!(a.unread.contains(&session));
    assert!(a.queued[&session][0].contains("agent 7 finished"));
    assert!(a.last_status().contains("background agent finished in:"));
}

#[tokio::test]
async fn a_turn_ending_leaves_background_agents_running_in_agents() {
    use crate::provider::{SubagentEvent, SubagentUpdate};
    use crate::subagent::BackgroundMsg;
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    send(&mut a, "first");
    let session = a.session.as_ref().unwrap().id.clone();
    let task = a.active_chat_task().unwrap().id;
    let update = |event| BackgroundMsg::Update {
        session_id: session.clone(),
        update: Box::new(SubagentUpdate {
            id: "run-1".into(),
            number: 9,
            event,
        }),
    };
    a.on_background(update(SubagentEvent::Started {
        prompt: "long job".into(),
        model: "a/one".into(),
        writable: false,
        max_steps: 20,
    }));
    a.on_chat_event(task, StreamEvent::Token("ok".into()))
        .unwrap();
    a.on_chat_event(task, StreamEvent::Done).unwrap();
    let run = a.live_subagent("run-1").unwrap();
    assert_eq!(run.status, crate::app::SubagentStatus::Running);

    a.on_background(BackgroundMsg::Stopped {
        session_id: session.clone(),
        number: 9,
    });
    let run = a.live_subagent("run-1").unwrap();
    assert_eq!(run.status, crate::app::SubagentStatus::Failed);
    assert_eq!(run.rows.last().unwrap().content, "stopped");

    // In incognito, and where the process ends with the reply, nothing detaches.
    assert!(a.chat_tool_defs().iter().all(|def| def.name != "agents"));
}

#[tokio::test]
async fn update_check_notifies_only_for_newer_versions() {
    let mut a = app_with_key();
    a.on_update_check(Some("99.0.0".into()));
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("run `dugix update`"));
    assert_eq!(a.notifications.len(), 1);
    a.on_update_check(Some("0.0.1".into()));
    a.on_update_check(None);
    assert_eq!(a.notifications.len(), 1, "only newer versions notify");
}

#[tokio::test]
async fn update_check_due_is_daily_throttled() {
    let db = Db::open_in_memory().unwrap();
    assert!(db.update_check_due(), "first check of the day is due");
    assert!(!db.update_check_due(), "second check same day is throttled");
}

#[tokio::test]
async fn concurrent_chat_tasks_route_results_to_their_origin_sessions() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "first".to_string(),
    })
    .unwrap();
    let first_session = a.session.as_ref().unwrap().id.clone();
    let first_task = a
        .chat_task_for_session(&first_session)
        .map(|task| task.id)
        .unwrap();

    a.new_session();
    a.current_model = Some("b/two".into());
    a.execute(AppCommand::Send {
        text: "second".to_string(),
    })
    .unwrap();
    let second_session = a.session.as_ref().unwrap().id.clone();
    let second_task = a
        .chat_task_for_session(&second_session)
        .map(|task| task.id)
        .unwrap();
    assert_ne!(first_session, second_session);
    assert_ne!(first_task, second_task);

    a.on_chat_event(first_task, StreamEvent::Token("answer one".into()))
        .unwrap();
    a.on_chat_event(second_task, StreamEvent::Token("answer two".into()))
        .unwrap();
    a.on_chat_event(first_task, StreamEvent::Done).unwrap();
    a.on_chat_event(second_task, StreamEvent::Done).unwrap();

    let first = a.db.load_messages(&first_session).unwrap();
    assert_eq!(first.last().unwrap().content, "answer one");
    assert_eq!(first.last().unwrap().model.as_deref(), Some("a/one"));
    assert_eq!(a.messages.last().unwrap().content, "answer two");
    assert_eq!(a.messages.last().unwrap().model.as_deref(), Some("b/two"));
    assert_eq!(a.notifications.len(), 1);
    assert!(a.unread.contains(&first_session));
}

#[tokio::test]
async fn opencode_split_usage_merges_cost_into_one_row() {
    let mut a = app_with_key();
    a.current_model = Some("go:deepseek-v4-pro".into());
    a.execute(AppCommand::Send {
        text: "hi".to_string(),
    })
    .unwrap();
    let session = a.session.as_ref().unwrap().id.clone();
    let task = a.chat_task_for_session(&session).map(|t| t.id).unwrap();

    a.on_chat_event(
        task,
        StreamEvent::Usage(crate::provider::Usage {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            cache_read_tokens: 60,
            cache_creation_tokens: 0,
            prompt_convention: Default::default(),
            cost: None,
        }),
    )
    .unwrap();
    a.on_chat_event(
        task,
        StreamEvent::Usage(crate::provider::Usage {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            prompt_convention: Default::default(),
            cost: Some(0.0042),
        }),
    )
    .unwrap();

    let rows = a.db.usage_recent(10, None).unwrap();
    assert_eq!(rows.len(), 1, "split accounting must log exactly one row");
    assert_eq!(rows[0].prompt_tokens, 100);
    assert_eq!(rows[0].completion_tokens, 20);
    assert_eq!(rows[0].cache_read_tokens, 60);
    assert_eq!(rows[0].cost, Some(0.0042));
    assert!(a.meter.last_cache_rate.is_some());
}

#[tokio::test]
async fn each_real_api_usage_event_gets_its_own_row() {
    let mut a = app_with_key();
    a.current_model = Some("go:deepseek-v4-pro".into());
    a.execute(AppCommand::Send {
        text: "hi".to_string(),
    })
    .unwrap();
    let session = a.session.as_ref().unwrap().id.clone();
    let task = a.chat_task_for_session(&session).map(|t| t.id).unwrap();

    for prompt_tokens in [100, 140] {
        a.on_chat_event(
            task,
            StreamEvent::Usage(crate::provider::Usage {
                prompt_tokens,
                completion_tokens: 20,
                total_tokens: prompt_tokens + 20,
                cache_read_tokens: prompt_tokens.saturating_sub(20),
                cache_creation_tokens: 0,
                prompt_convention: Default::default(),
                cost: None,
            }),
        )
        .unwrap();
    }

    let rows = a.db.usage_recent(10, None).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].prompt_tokens, 140);
    assert_eq!(rows[1].prompt_tokens, 100);
}

#[tokio::test]
async fn cost_only_usage_event_is_logged_with_zero_tokens() {
    let mut a = app_with_key();
    a.current_model = Some("deepseek-v4-flash-free".into());
    a.execute(AppCommand::Send {
        text: "hi".to_string(),
    })
    .unwrap();
    let session = a.session.as_ref().unwrap().id.clone();
    let task = a.chat_task_for_session(&session).map(|t| t.id).unwrap();
    a.meter.last_cache_rate = Some(0.5);

    a.on_chat_event(
        task,
        StreamEvent::Usage(crate::provider::Usage {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            prompt_convention: Default::default(),
            cost: Some(0.0),
        }),
    )
    .unwrap();

    let rows = a.db.usage_recent(10, None).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].prompt_tokens, 0);
    assert_eq!(rows[0].cost, Some(0.0));
    assert_eq!(
        a.meter.last_cache_rate,
        Some(0.5),
        "cost-only events must not clear the cache rate"
    );
}

#[tokio::test]
async fn chat_task_limit_rejects_the_eleventh_task() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    for index in 0..MAX_CHAT_TASKS {
        if index > 0 {
            a.new_session();
        }
        let message = format!("message {index}");
        a.execute(AppCommand::Send {
            text: message.to_string(),
        })
        .unwrap();
    }
    assert_eq!(a.chat_task_count(), MAX_CHAT_TASKS);

    a.new_session();
    a.execute(AppCommand::Send {
        text: "rejected".to_string(),
    })
    .unwrap();
    assert_eq!(a.chat_task_count(), MAX_CHAT_TASKS);
    assert!(a.session.is_none());
    let (sets, status) = a.drain_ui_events();
    assert_eq!(sets, vec!["rejected".to_string()]);
    assert!(status.contains("task limit reached"));
}

#[tokio::test]
async fn clicking_a_completion_notification_opens_its_session() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "first".to_string(),
    })
    .unwrap();
    let first_session = a.session.as_ref().unwrap().id.clone();
    let first_task = a
        .chat_task_for_session(&first_session)
        .map(|task| task.id)
        .unwrap();
    a.new_session();
    a.on_chat_event(first_task, StreamEvent::Token("done".into()))
        .unwrap();
    a.on_chat_event(first_task, StreamEvent::Done).unwrap();

    assert_eq!(a.notifications.len(), 1);
    a.activate_notification(0).unwrap();
    assert_eq!(a.session.as_ref().unwrap().id, first_session);
    assert!(a.notifications.is_empty());
    assert!(!a.unread.contains(&first_session));
}

#[tokio::test]
async fn opening_a_session_clears_its_unread_marker() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    let origin = a.session.as_ref().unwrap().id.clone();
    a.new_session();
    a.on_stream_event(crate::provider::StreamEvent::Token("done".into()))
        .unwrap();
    a.on_stream_event(crate::provider::StreamEvent::Done)
        .unwrap();
    assert!(a.unread.contains(&origin));

    a.switch_to_session_by_id(&origin).unwrap();
    assert_eq!(a.session.as_ref().unwrap().id, origin);
    assert!(!a.unread.contains(&origin));
    assert_eq!(a.messages.last().unwrap().content, "done");
}

#[tokio::test]
async fn welcome_screen_shows_while_a_stream_runs_elsewhere() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    assert!(!a.is_welcome());
    a.new_session();
    assert!(a.is_welcome());
}

#[tokio::test]
async fn esc_stop_keeps_partial_response() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hello".to_string(),
    })
    .unwrap();
    a.on_stream_event(crate::provider::StreamEvent::Token("partial answer".into()))
        .unwrap();
    a.stop_stream().unwrap();
    assert!(!a.is_streaming());
    assert!(a.chat_tasks.is_empty());
    assert_eq!(a.messages.last().unwrap().content, "partial answer");
    assert_eq!(a.last_status(), "response stopped");
    a.stop_stream().unwrap();
}

#[test]
fn effort_accepted_follows_the_models_own_list() {
    let db = Db::open_in_memory().unwrap();
    let mut a = App::new(db, Some("k"), test_space());
    a.models = vec![
        Model {
            id: "claude".into(),
            name: "C".into(),
            reasoning_efforts: crate::provider::ReasoningEffort::WITH_MINIMAL.to_vec(),
            context_length: None,
            supports_images: false,
            supports_image_generation: false,
            supports_video_generation: false,
            backend: BackendTag::OpenRouter,
            pricing: None,
            aliases: Vec::new(),
        },
        Model {
            id: "dumb".into(),
            name: "D".into(),
            reasoning_efforts: Vec::new(),
            context_length: None,
            supports_images: false,
            supports_image_generation: false,
            supports_video_generation: false,
            backend: BackendTag::OpenRouter,
            pricing: None,
            aliases: Vec::new(),
        },
    ];
    assert!(a.effort_accepted("claude", "minimal"));
    assert!(a.effort_accepted("claude", "high"));
    assert!(!a.effort_accepted("claude", "max"));
    assert!(!a.effort_accepted("dumb", "low"));
    assert!(a.effort_accepted("not-in-catalog", "high"));
}

#[tokio::test]
async fn starting_a_request_clears_an_unsupported_reasoning_preference() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".to_string());
    let session =
        a.db.create_session("t", "a/one", &a.active_space.id, "chat")
            .unwrap();
    a.session = Some(session);
    a.reasoning.insert("a/one".to_string(), "high".to_string());
    a.db.set_reasoning("a/one", Some("high")).unwrap();

    a.start_stream().unwrap();

    assert!(!a.reasoning.contains_key("a/one"));
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("cleared unsupported reasoning"));
    assert!(
        a.db.load_model_prefs()
            .unwrap()
            .iter()
            .find(|pref| pref.id == "a/one")
            .is_some_and(|pref| pref.reasoning.is_none())
    );
    for task in a.chat_tasks.values() {
        task.abort.abort();
    }
}

#[test]
fn settings_groups_cover_every_field_exactly_once() {
    let grouped: Vec<&str> = SETTINGS_GROUPS
        .iter()
        .flat_map(|g| g.fields.iter().map(|f| f.label()))
        .collect();
    let unique: std::collections::HashSet<&str> = grouped.iter().copied().collect();
    assert_eq!(
        grouped.len(),
        unique.len(),
        "a field appears in more than one group"
    );
    for f in SettingsField::ALL {
        assert!(
            grouped.contains(&f.label()),
            "field missing from SETTINGS_GROUPS: {}",
            f.label()
        );
    }
    assert_eq!(grouped.len(), SettingsField::ALL.len());
}

#[test]
fn base_system_prompt_is_always_present_and_resolves_verbosity() {
    let a = app_with_key();
    assert!(!a.base_system_prompt.is_empty());
    assert!(a.base_system_prompt.contains("{{verbosity}}"));
    let resolved = a.system_prompt();
    assert!(!resolved.contains("{{verbosity}}"));
    assert!(resolved.contains(verbosity_clause("concise")));
}

#[test]
fn base_prompt_has_no_volatile_or_stale_text() {
    for text in ["{{datetime}}", "OpenRouter", "web-search"] {
        assert!(!config::BASE_SYSTEM_PROMPT.contains(text), "{text}");
    }
    assert!(config::BASE_SYSTEM_PROMPT.contains("{{verbosity}}"));
}

#[test]
fn system_prompt_is_static_first() {
    let mut a = app_with_key();
    let instructions = "Space instructions: prefer concrete examples.";
    std::fs::write(
        a.space.instructions_path(&a.active_space.name),
        instructions,
    )
    .unwrap();
    let overlay = "User additions: answer in French.";
    a.system_prompt_overlay = overlay.into();
    install_test_skill(
        &mut a,
        "prompt-order",
        "Check prompt order",
        "Use examples.",
    );
    a.memory_snapshot = "The user prefers Rust.".into();
    a.interactive_ui = true;

    let prompt = a.system_prompt();
    let positions = [
        config::BASE_SYSTEM_PROMPT.lines().next().unwrap(),
        "## Rendering",
        crate::interactive::INSTRUCTIONS,
        "## Environment",
        instructions,
        overlay,
        "## Skills",
        "## Memory",
        "## Now",
    ]
    .map(|text| prompt.find(text).unwrap());
    assert!(positions.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(!prompt[positions[positions.len() - 1]..].contains("\n\n## "));
}

#[test]
fn two_epochs_share_the_whole_prefix_before_now() {
    let mut a = app_with_key();
    a.interactive_ui = true;
    a.prompt_datetime = "2026-07-06 12:00 UTC".into();
    let first = a.system_prompt();
    a.prompt_datetime = "2026-07-07 13:00 UTC".into();
    let second = a.system_prompt();

    let (first_prefix, first_tail) = first.split_once("## Now").unwrap();
    let (second_prefix, second_tail) = second.split_once("## Now").unwrap();
    assert_eq!(first_prefix, second_prefix);
    assert_ne!(first_tail, second_tail);
    assert!(first_tail.contains("2026-07-06 12:00 UTC"));
    assert!(second_tail.contains("2026-07-07 13:00 UTC"));
}

#[test]
fn environment_names_backend_model_and_os() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let section = a.environment_section();
    assert!(section.contains("Backend: OpenRouter · model a/one"));
    assert!(section.contains(&format!(
        "- OS: {} ({})",
        std::env::consts::OS,
        std::env::consts::ARCH
    )));

    a.current_model = None;
    let section = a.environment_section();
    assert!(!section.contains("Backend:"));
    assert!(section.contains(std::env::consts::OS));

    a.current_model = Some("openai:unconfigured".into());
    let section = a.environment_section();
    assert!(!section.contains("Backend:"));
    assert!(section.contains(std::env::consts::OS));
}

#[test]
fn prompt_mentions_only_tools_that_exist() {
    let a = app_with_key();
    let defs = a.toolbox.defs();
    let now = a.now_section();
    for text in [config::BASE_SYSTEM_PROMPT, now.as_str()] {
        for token in text.split('`').skip(1).step_by(2).filter(|token| {
            !token.is_empty()
                && token
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
        }) {
            assert!(
                defs.iter().any(|tool| tool.name == token),
                "prompt advertises unavailable tool `{token}`"
            );
        }
    }
    assert!(now.starts_with("## Now"));
}

#[test]
fn rendering_section_only_for_capable_clients() {
    let mut a = app_with_key();
    assert!(!a.system_prompt().contains("## Rendering"));
    a.interactive_ui = true;
    let prompt = a.system_prompt();
    assert!(prompt.contains("## Rendering"));
    for kind in ["flowchart", "sequenceDiagram", "stateDiagram-v2"] {
        assert!(prompt.contains(kind), "{kind}");
    }
}

#[test]
fn system_prompt_appends_overlay_after_base() {
    let mut a = app_with_key();
    a.system_prompt_overlay = "Always answer in French. Today is {{datetime}}.".into();
    let prompt = a.system_prompt();
    let base_first_line = config::BASE_SYSTEM_PROMPT.lines().next().unwrap();
    let overlay = format!("Always answer in French. Today is {}.", a.prompt_datetime);
    assert!(prompt.find(base_first_line).unwrap() < prompt.find(&overlay).unwrap());
    assert!(!prompt.contains("{{"));
}

#[test]
fn empty_overlay_adds_nothing() {
    let mut a = app_with_key();
    a.system_prompt_overlay.clear();
    let without_overlay = a.system_prompt();
    for overlay in ["", " \t\n "] {
        a.system_prompt_overlay = overlay.into();
        assert_eq!(a.system_prompt(), without_overlay);
    }
}

#[test]
fn last_used_model_restored_on_startup() {
    let db = Db::open_in_memory().unwrap();
    db.mark_model_used("a/one").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(2));
    db.mark_model_used("b/two").unwrap();
    let a = App::new(db, Some("k"), test_space());
    assert_eq!(a.current_model.as_deref(), Some("b/two"));
}

#[test]
fn context_used_and_limit() {
    let mut a = app_with_key();
    a.skills.clear();
    a.base_system_prompt = String::new();
    a.models[0].context_length = Some(1000);
    a.current_model = Some("a/one".into());
    assert_eq!(a.context_limit(), Some(1000));
    let prompt_only = a.context_used();
    a.messages.push(Message {
        role: "user".into(),
        content: "x".repeat(40),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });
    assert_eq!(a.context_used(), prompt_only + 10);
}

fn context_row(role: &str, content: String) -> Message {
    Message {
        role: role.into(),
        content,
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    }
}

#[test]
fn context_bar_adds_only_what_changed_since_the_last_exact_count() {
    let mut a = app_with_key();
    a.skills.clear();
    a.base_system_prompt = String::new();
    a.messages
        .push(context_row("user", "\\\"x\\\" ".repeat(20_000)));
    a.observe_context(1, 30_000);
    assert_eq!(a.context_used(), 30_000, "idle with nothing new: exact");

    a.messages.push(context_row("assistant", "y".repeat(400)));
    let ratio = a.meter.ratio.unwrap();
    assert_eq!(a.context_used(), 30_000 + (100.0 * ratio).round() as u64);
    assert!(
        a.context_used() < 31_000,
        "re-estimating the whole conversation would overshoot by thousands"
    );
}

#[test]
fn smaller_count_inside_a_turn_is_a_sub_agent_and_does_not_move_the_bar() {
    let mut a = app_with_key();
    a.skills.clear();
    a.base_system_prompt = String::new();
    a.messages.push(context_row("user", "x".repeat(4_000)));
    a.observe_context(7, 50_000);
    a.observe_context(7, 3_000);
    assert_eq!(a.meter.total, Some(50_000));
    a.observe_context(7, 51_000);
    assert_eq!(a.meter.total, Some(51_000));
    a.observe_context(8, 45_000);
    assert_eq!(a.meter.total, Some(45_000));
}

#[test]
fn estimate_without_an_exact_count_uses_the_learned_ratio() {
    let mut a = app_with_key();
    a.skills.clear();
    a.base_system_prompt = String::new();
    a.messages.push(context_row("user", "x".repeat(4_000)));
    a.observe_context(1, 1_500);
    assert_eq!(a.context_used(), 1_500);
    a.meter.total = None;
    assert_eq!(a.context_used(), 1_500, "no jump back to the raw estimate");
}

#[tokio::test]
async fn streaming_context_estimate_does_not_shrink_below_last_exact_total() {
    let mut a = app_with_key();
    a.base_system_prompt.clear();
    a.skills.clear();
    a.meter.total = Some(10_000);
    let task = tokio::spawn(async {});
    let abort = task.abort_handle();
    let _ = task.await;
    a.chat_tasks.insert(
        1,
        ChatTask {
            id: 1,
            session_id: String::new(),
            session_title: String::new(),
            space_id: String::new(),
            model: "a/one".into(),
            model_id: "a/one".into(),
            backend: BackendTag::OpenRouter,
            incognito: false,
            buffer: String::new(),
            thinking: String::new(),
            tool_status: None,
            running_tools: Vec::new(),
            usage: None,
            usage_row_id: None,
            started: std::time::Instant::now(),
            thinking_idx: 0,
            spinner_color: SpinnerColor::Green,
            abort,
        },
    );

    assert_eq!(a.context_used(), 10_000);
}

#[test]
fn compaction_narrows_effective_messages_and_context_used() {
    let mut a = app_with_key();
    a.skills.clear();
    a.base_system_prompt = String::new();
    a.models[0].context_length = Some(1000);
    a.current_model = Some("a/one".into());
    let prompt_only = a.context_used();
    let space = a.active_space.id.clone();
    let mut s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    for i in 0..4 {
        a.messages.push(Message {
            role: if i % 2 == 0 { "user" } else { "assistant" }.into(),
            content: "x".repeat(40),
            model: None,
            reasoning: None,
            tokens: None,
            secs: None,
            cost: None,
            phrase: None,
            persona: None,
            created_at: None,
        });
    }
    s.compact_summary = Some("y".repeat(80));
    s.compact_through = 2;
    a.session = Some(s);

    assert_eq!(a.effective_messages().len(), 2);
    assert_eq!(a.context_used(), prompt_only + 40);
}

#[test]
fn on_compact_result_persists_and_clears_stale_total() {
    let mut a = app_with_key();
    a.models[0].context_length = Some(1000);
    a.current_model = Some("a/one".into());
    let space = a.active_space.id.clone();
    let s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    let sid = s.id.clone();
    a.session = Some(s);
    a.meter.total = Some(999);

    a.on_compact_result(Some((sid.clone(), "digest".into(), 3, 61)));

    assert_eq!(
        a.session.as_ref().unwrap().compact_summary.as_deref(),
        Some("digest")
    );
    assert_eq!(a.session.as_ref().unwrap().compact_through, 3);
    assert!(a.meter.total.is_none());
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("compacted: 61%"));
    let reloaded = &a.db.list_sessions(&space).unwrap()[0];
    assert_eq!(reloaded.compact_summary.as_deref(), Some("digest"));
}

#[test]
fn maybe_compact_noop_when_disabled_or_under_threshold() {
    let mut a = app_with_key();
    a.models[0].context_length = Some(1000);
    a.current_model = Some("a/one".into());
    a.settings.compact_threshold = 0;
    a.maybe_compact();
    assert!(a.compaction.rx.is_none());

    a.settings.compact_threshold = 60;
    a.maybe_compact();
    assert!(a.compaction.rx.is_none());
}

#[tokio::test]
async fn force_compact_reports_why_it_no_ops() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());

    a.force_compact();
    assert!(a.compaction.rx.is_none());
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("no active session"));

    let space = a.active_space.id.clone();
    let mut s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    s.compact_through = 0;
    a.session = Some(s);
    a.force_compact();
    assert!(a.compaction.rx.is_none());
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("nothing new"));

    a.messages.push(Message {
        role: "user".into(),
        content: "hi".into(),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });
    a.force_compact();
    assert!(a.compaction.rx.is_some());
}

#[test]
fn context_breakdown_reports_system_memory_conversation() {
    let mut a = app_with_key();
    a.models[0].context_length = Some(1000);
    a.current_model = Some("a/one".into());
    a.messages.push(Message {
        role: "user".into(),
        content: "x".repeat(40),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });
    let b = a.context_breakdown();
    assert_eq!(b.conversation_tokens, 10);
    assert!(b.system_tokens > 0);
    assert_eq!(b.limit, Some(1000));
    assert!(!b.compacted);
}

#[test]
fn compact_summary_view_and_edit_roundtrip() {
    let mut a = app_with_key();
    assert!(a.compact_summary_path().is_none());

    let space = a.active_space.id.clone();
    let mut s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    s.compact_summary = Some("original digest".into());
    s.compact_through = 2;
    a.session = Some(s);

    let path = a.compact_summary_path().unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "original digest");

    std::fs::write(&path, "hand-edited digest\n").unwrap();
    a.reload_compact_summary(&path).unwrap();
    assert_eq!(
        a.session.as_ref().unwrap().compact_summary.as_deref(),
        Some("hand-edited digest")
    );
    let reloaded = &a.db.list_sessions(&space).unwrap()[0];
    assert_eq!(
        reloaded.compact_summary.as_deref(),
        Some("hand-edited digest")
    );
    assert_eq!(reloaded.compact_through, 2);
}

#[test]
fn imported_files_stay_out_of_the_system_prompt() {
    let mut a = app_with_key();
    let before = a.system_prompt();
    let dir = a.space.files_dir(&a.active_space.name);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("plan.md"), "SECRET-CONTENT-MARKER inside").unwrap();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        a.rescan_files();
    });

    let prefix = |prompt: &str| prompt.split("## Now").next().unwrap().to_string();
    assert_eq!(prefix(&a.system_prompt()), prefix(&before));
    assert!(!a.system_prompt().contains("plan.md"));
}

#[test]
fn memory_snapshot_stays_stable_until_refresh() {
    let mut a = app_with_key();
    let space = a.active_space.id.clone();
    crate::memory::add(
        a.db.conn(),
        &space,
        "About you",
        "first fact",
        None,
        Some(true),
    )
    .unwrap();
    a.refresh_memory_snapshot();
    let first_epoch = a.cache_epoch;
    assert!(a.system_prompt().contains("first fact"));

    crate::memory::add(a.db.conn(), &space, "About you", "newer fact", None, None).unwrap();
    assert!(!a.system_prompt().contains("newer fact"));
    assert_eq!(a.cache_epoch, first_epoch);

    a.refresh_memory_snapshot();
    assert!(a.system_prompt().contains("newer fact"));
    // The snapshot reaches a conversation only when its frozen prefix is rebuilt.
    assert_eq!(a.cache_epoch, first_epoch);
}

#[test]
fn embedding_default_is_prefixed_for_non_openrouter_bootstrap_backend() {
    let db = Db::open_in_memory().unwrap();
    let a = App::new(db, Some("sk-openai-test-key"), test_space());

    assert_eq!(a.index.embedding_model, "openai:text-embedding-3-small");
}

#[tokio::test]
async fn finish_stream_persists_assistant_message() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hi".to_string(),
    })
    .unwrap();
    a.on_stream_event(StreamEvent::Token("pong".into()))
        .unwrap();
    a.on_stream_event(StreamEvent::Done).unwrap();
    assert!(!a.is_streaming());
    assert_eq!(a.messages.last().unwrap().content, "pong");
    let sid = a.session.as_ref().unwrap().id.clone();
    assert_eq!(a.db.load_messages(&sid).unwrap().len(), 2);
}

#[tokio::test]
async fn stream_error_is_persisted_in_transcript_and_not_replayed() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hi".to_string(),
    })
    .unwrap();
    a.on_stream_event(StreamEvent::Token("partial answer".into()))
        .unwrap();
    a.on_stream_event(StreamEvent::Error("backend unavailable".into()))
        .unwrap();

    assert!(!a.is_streaming());
    assert_eq!(a.messages[a.messages.len() - 2].content, "partial answer");
    assert_eq!(a.messages.last().unwrap().role, "error");
    assert_eq!(a.messages.last().unwrap().content, "backend unavailable");
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("backend unavailable"));

    let sid = &a.session.as_ref().unwrap().id;
    let stored = a.db.load_messages(sid).unwrap();
    assert_eq!(stored.last().unwrap().role, "error");
    assert_eq!(stored.last().unwrap().content, "backend unavailable");
    assert!(
        a.build_history()
            .iter()
            .all(|message| !message.content.contains("backend unavailable"))
    );
}

#[test]
fn build_history_compresses_duplicate_tool_results_and_keeps_changed_ones() {
    let mut a = app_with_key();
    let s =
        a.db.create_session("t", "a/one", &a.active_space.id, "chat")
            .unwrap();
    a.session = Some(s);
    a.messages.push(Message {
        role: "user".into(),
        content: "read the file".into(),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });
    let row = |result: &str| {
        serde_json::json!({
            "name": "read_file",
            "arguments": r#"{"name":"a.txt"}"#,
            "result": result,
        })
        .to_string()
    };
    for result in ["v1", "v1", "v2"] {
        a.messages.push(Message {
            role: "tool_call".into(),
            content: row(result),
            model: None,
            reasoning: None,
            tokens: None,
            secs: None,
            cost: None,
            phrase: None,
            persona: None,
            created_at: None,
        });
    }
    let history = a.build_history();
    let tools: Vec<&str> = history
        .iter()
        .filter(|m| m.role == "tool")
        .map(|m| m.content.as_str())
        .collect();
    assert_eq!(tools.len(), 3, "all three calls still replayed");
    assert_eq!(tools[0], "v1", "first read stays full");
    assert!(
        tools[1].starts_with(crate::tools::TOOL_RESULT_OMITTED_PREFIX),
        "identical re-read compressed, got: {}",
        tools[1]
    );
    assert!(tools[1].contains("read_file a.txt"), "{}", tools[1]);
    assert_eq!(tools[2], "v2", "changed re-read stays full");
}

#[test]
fn history_prefix_survives_repeated_new_requests() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let session =
        a.db.create_session("history", "a/one", &a.active_space.id, "chat")
            .unwrap();
    for i in 0..100 {
        a.db.add_user_message(&session.id, &format!("user turn {i}"))
            .unwrap();
        a.db.add_assistant_message(
            &session.id,
            &format!("assistant turn {i}"),
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    }
    a.session = Some(session.clone());
    a.messages = a.db.load_messages(&session.id).unwrap();

    let first = a.build_history();
    assert_eq!(
        first
            .iter()
            .filter(|message| message.role == "user")
            .count(),
        100
    );
    assert_eq!(
        first
            .iter()
            .filter(|message| message.role == "assistant")
            .count(),
        100
    );

    a.db.add_user_message(&session.id, "user turn 100").unwrap();
    a.messages = a.db.load_messages(&session.id).unwrap();
    let second = a.build_history();
    assert!(
        second
            .iter()
            .any(|message| message.content == "user turn 100")
    );
    assert_eq!(
        serde_json::to_value(&first).unwrap(),
        serde_json::to_value(&second[..first.len()]).unwrap()
    );
}

#[test]
fn hundred_turns_preserve_messages_tool_inputs_results_and_wire_prefixes() {
    let mut a = app_with_key();
    a.base_system_prompt.clear();
    a.skills.clear();
    a.current_model = Some("a/one".into());
    let session =
        a.db.create_session("many turns", "a/one", &a.active_space.id, "chat")
            .unwrap();
    a.session = Some(session.clone());

    let mut previous_wire: Option<Vec<serde_json::Value>> = None;
    for turn in 0..100 {
        let user = format!("user turn {turn}: preserve this input");
        a.db.add_user_message(&session.id, &user).unwrap();
        a.messages.push(Message {
            role: "user".into(),
            content: user,
            model: None,
            reasoning: None,
            tokens: None,
            secs: None,
            cost: None,
            phrase: None,
            persona: None,
            created_at: None,
        });

        for call_index in 0..2 {
            let id = format!("call-{turn}-{call_index}");
            let name = format!("tool-{call_index}");
            let arguments = format!(r#"{{"turn":{turn},"input":"value-{call_index}"}}"#);
            let result = format!("result for turn {turn}, call {call_index}");
            a.on_stream_event(StreamEvent::ToolCall {
                id,
                reasoning: (call_index == 0).then(|| format!("reasoning for turn {turn}")),
                assistant_content: (call_index == 0).then(|| format!("tool batch for turn {turn}")),
                step_start: call_index == 0,
                name,
                arguments,
                result,
            })
            .unwrap();
        }

        let answer = format!("assistant answer for turn {turn}");
        a.db.add_assistant_message(&session.id, &answer, None, None, None, None, None, None)
            .unwrap();
        a.messages.push(Message {
            role: "assistant".into(),
            content: answer,
            model: None,
            reasoning: None,
            tokens: None,
            secs: None,
            cost: None,
            phrase: None,
            persona: None,
            created_at: None,
        });

        let history = a.build_history();
        let wire: Vec<serde_json::Value> = history
            .iter()
            .map(serde_json::to_value)
            .collect::<serde_json::Result<_>>()
            .unwrap();
        if let Some(previous) = &previous_wire {
            assert_eq!(
                &wire[..previous.len()],
                previous.as_slice(),
                "wire prefix changed after turn {turn}"
            );
        }
        previous_wire = Some(wire);
    }

    let history = a.build_history();
    let mut cursor = 1;
    for turn in 0..100 {
        assert_eq!(history[cursor].role, "user");
        assert_eq!(
            history[cursor].content,
            format!("user turn {turn}: preserve this input")
        );
        cursor += 1;

        let batch = &history[cursor];
        assert_eq!(batch.role, "assistant");
        assert_eq!(batch.content, format!("tool batch for turn {turn}"));
        let calls = batch.tool_calls.as_ref().unwrap();
        assert_eq!(calls.len(), 2);
        for (call_index, call) in calls.iter().enumerate() {
            assert_eq!(call.id, format!("call-{turn}-{call_index}"));
            assert_eq!(call.name, format!("tool-{call_index}"));
            assert_eq!(
                call.arguments,
                format!(r#"{{"turn":{turn},"input":"value-{call_index}"}}"#)
            );
        }
        cursor += 1;

        for call_index in 0..2 {
            let tool = &history[cursor];
            assert_eq!(tool.role, "tool");
            assert_eq!(
                tool.tool_call_id.as_deref(),
                Some(format!("call-{turn}-{call_index}").as_str())
            );
            assert_eq!(
                tool.content,
                format!("result for turn {turn}, call {call_index}")
            );
            cursor += 1;
        }
        assert_eq!(history[cursor].role, "assistant");
        assert_eq!(
            history[cursor].content,
            format!("assistant answer for turn {turn}")
        );
        cursor += 1;
    }
    assert_eq!(cursor, history.len());

    let persisted = a.db.load_messages(&session.id).unwrap();
    assert_eq!(persisted.len(), 100 * 4);
    a.messages = persisted;
    let reloaded_wire: Vec<serde_json::Value> = a
        .build_history()
        .iter()
        .map(serde_json::to_value)
        .collect::<serde_json::Result<_>>()
        .unwrap();
    assert_eq!(reloaded_wire, previous_wire.unwrap());
}

fn install_test_skill(a: &mut App, name: &str, desc: &str, body: &str) {
    let dir = std::env::temp_dir().join(format!("dugix-test-skill-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: {desc}\n---\n{body}"),
    )
    .unwrap();
    a.skills.push(crate::skills::Skill {
        name: name.to_string(),
        description: desc.to_string(),
        dir,
    });
}

#[tokio::test]
async fn forced_skill_with_trailing_text_sends_immediately() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    install_test_skill(
        &mut a,
        "web-search",
        "Search the web",
        "search instructions",
    );
    a.run_command("web-search rust news").unwrap();
    assert!(a.forced_skill.is_none());
    assert_eq!(a.messages.last().unwrap().content, "rust news");
    assert!(a.is_streaming());
}

#[test]
fn forced_skill_without_text_arms_for_next_message() {
    let mut a = app_with_key();
    install_test_skill(
        &mut a,
        "web-search",
        "Search the web",
        "search instructions",
    );
    a.run_command("web-search").unwrap();
    assert_eq!(a.forced_skill.as_deref(), Some("web-search"));
    let (_, status) = a.drain_ui_events();
    assert!(status.contains("armed"));
}

#[tokio::test]
async fn forced_skill_persists_as_a_row_before_the_user_message() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    install_test_skill(
        &mut a,
        "web-search",
        "Search the web",
        "search instructions",
    );
    a.run_command("web-search rust news").unwrap();

    let tail = &a.messages[a.messages.len() - 2..];
    assert_eq!(tail[0].role, "skill");
    assert!(tail[0].content.starts_with("web-search\n"));
    assert!(tail[0].content.contains("search instructions"));
    assert_eq!(tail[1].role, "user");
    assert_eq!(tail[1].content, "rust news");

    let persisted = a.db.load_messages(&a.session.as_ref().unwrap().id).unwrap();
    assert_eq!(persisted.len(), a.messages.len());
    let persisted_tail = &persisted[persisted.len() - 2..];
    for (stored, message) in persisted_tail.iter().zip(tail) {
        assert_eq!(stored.role, message.role);
        assert_eq!(stored.content, message.content);
    }
}

#[tokio::test]
async fn skill_row_replays_as_a_user_message_every_later_turn() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    install_test_skill(
        &mut a,
        "web-search",
        "Search the web",
        "search instructions",
    );
    a.run_command("web-search rust news").unwrap();
    let first_history = a.build_history();

    a.messages = a.db.load_messages(&a.session.as_ref().unwrap().id).unwrap();
    std::fs::write(
        a.skills.last().unwrap().dir.join("SKILL.md"),
        "changed instructions",
    )
    .unwrap();
    for (role, content) in [("assistant", "Here is the news"), ("user", "Tell me more")] {
        a.messages.push(Message {
            role: role.into(),
            content: content.into(),
            model: None,
            reasoning: None,
            tokens: None,
            secs: None,
            cost: None,
            phrase: None,
            persona: None,
            created_at: None,
        });
    }

    let history = a.build_history();
    let skill_messages: Vec<_> = history
        .iter()
        .enumerate()
        .filter(|(_, m)| {
            m.content
                .contains("Follow these instructions for the rest of this conversation")
        })
        .collect();
    assert_eq!(skill_messages.len(), 1);
    let (skill_index, skill) = skill_messages[0];
    assert_eq!(skill.role, "user");
    assert_eq!(
        skill.content,
        "The user invoked the skill 'web-search'. Follow these instructions for the rest of this conversation:\nsearch instructions"
    );
    let user_index = history
        .iter()
        .position(|m| m.content == "rust news")
        .unwrap();
    assert!(skill_index < user_index);
    assert!(
        !history
            .iter()
            .any(|m| m.role == "system" && m.content.contains("search instructions"))
    );

    let prefix = serde_json::to_value(&history[..=skill_index]).unwrap();
    assert_eq!(
        prefix,
        serde_json::to_value(&first_history[..=skill_index]).unwrap()
    );
    assert_eq!(
        prefix,
        serde_json::to_value(&a.build_history()[..=skill_index]).unwrap()
    );
}

#[test]
fn build_history_leaves_an_armed_skill_armed() {
    let mut a = app_with_key();
    install_test_skill(
        &mut a,
        "web-search",
        "Search the web",
        "search instructions",
    );
    a.run_command("web-search").unwrap();
    a.build_history();
    assert_eq!(a.forced_skill.as_deref(), Some("web-search"));
}

#[tokio::test]
async fn incognito_skill_row_stays_out_of_the_db() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.incognito = true;
    install_test_skill(
        &mut a,
        "web-search",
        "Search the web",
        "search instructions",
    );
    a.run_command("web-search").unwrap();
    a.send_message("rust news".into()).unwrap();
    assert!(a.messages.iter().any(|m| m.role == "skill"));
    let persisted = a.db.load_messages(&a.session.as_ref().unwrap().id).unwrap();
    assert!(!persisted.iter().any(|m| m.role == "skill"));
}

#[test]
fn split_inline_reasoning_strips_think_tags() {
    let (content, reasoning) = split_inline_reasoning("plain answer, no tags");
    assert_eq!(content, "plain answer, no tags");
    assert_eq!(reasoning, None);

    let (content, reasoning) =
        split_inline_reasoning("<think>let me work this out</think>the actual answer");
    assert_eq!(content, "the actual answer");
    assert_eq!(reasoning.as_deref(), Some("let me work this out"));

    let (content, reasoning) =
        split_inline_reasoning("intro <think>step one</think>middle<think>step two</think> outro");
    assert_eq!(content, "intro middle outro");
    assert_eq!(reasoning.as_deref(), Some("step one\nstep two"));

    let (content, reasoning) = split_inline_reasoning("<think>still thinking...");
    assert_eq!(content, "");
    assert_eq!(reasoning.as_deref(), Some("still thinking..."));
}

#[tokio::test]
async fn finish_stream_strips_inline_think_tags_into_reasoning() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Send {
        text: "hi".to_string(),
    })
    .unwrap();
    a.on_stream_event(StreamEvent::Token("<think>pondering</think>".into()))
        .unwrap();
    a.on_stream_event(StreamEvent::Token("the real answer".into()))
        .unwrap();
    a.on_stream_event(StreamEvent::Done).unwrap();

    let msg = a.messages.last().unwrap();
    assert_eq!(msg.content, "the real answer");
    assert_eq!(msg.reasoning.as_deref(), Some("pondering"));
}

#[test]
fn memory_file_is_not_imported_on_session_refresh() {
    let mut a = app_with_key();
    a.space.ensure_space_dir(&a.active_space.name).unwrap();
    let path = a.space.memory_path(&a.active_space.name);
    std::fs::write(&path, "1. likes rust\n2. uses vim\n").unwrap();
    a.refresh_memory_snapshot();
    assert!(path.exists());
    assert!(!a.system_prompt().contains("] likes rust"));
}

#[test]
fn memory_hints_replay_as_a_stable_user_prefix() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let space = a.active_space.id.clone();
    crate::memory::add(
        a.db.conn(),
        &space,
        "Release process",
        "tag before publishing to crates.io",
        None,
        None,
    )
    .unwrap();
    let question = "how should I release the next crate version?";
    let hint = a.memory_hint(question).unwrap();
    assert_eq!(hint.targets[0].label, "Release process");
    a.messages.push(memory::note("recall", hint.to_row()));
    a.messages.push(memory::note("user", question.into()));
    assert!(a.memory_hint(question).is_none());

    let first = a.build_history();
    let user = first.iter().rfind(|m| m.role == "user").unwrap();
    assert!(
        user.content
            .starts_with("[memory: possibly relevant — \"Release process\"")
    );
    assert!(user.content.ends_with(question));
    assert_eq!(first.iter().filter(|m| m.role == "user").count(), 1);
    let again = a.build_history();
    assert_eq!(
        serde_json::to_string(&first).unwrap(),
        serde_json::to_string(&again).unwrap()
    );
    a.incognito = true;
    assert!(a.memory_hint(question).is_none());
}

#[tokio::test]
async fn memory_tidy_sends_the_request_as_a_chat_turn() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Memory {
        action: MemoryAction::Tidy,
    })
    .unwrap();
    let request = crate::prompts::render(crate::prompts::MEMORY_TIDY, &[]);
    let user = a.messages.iter().find(|m| m.role == "user").unwrap();
    assert_eq!(user.content, request);
    let persisted = a.db.load_messages(&a.session.as_ref().unwrap().id).unwrap();
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0].role, "user");
    assert_eq!(persisted[0].content, request);
}

#[test]
fn memory_tidy_is_off_in_incognito() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.execute(AppCommand::Incognito { on: true }).unwrap();
    a.execute(AppCommand::Memory {
        action: MemoryAction::Tidy,
    })
    .unwrap();
    assert!(a.messages.is_empty());
    assert!(a.session.is_none());
    assert_eq!(a.last_status(), "memory is off in incognito");
}

#[test]
fn memory_parser_accepts_edit_and_tidy_only() {
    let a = app_with_key();
    for (command, action) in [
        ("memory", MemoryAction::Edit),
        ("memory edit", MemoryAction::Edit),
        ("memory tidy", MemoryAction::Tidy),
    ] {
        assert_eq!(a.parse_command(command), Ok(AppCommand::Memory { action }));
    }
    for command in [
        "memory apply",
        "memory discard",
        "memory undo",
        "memory invalid",
    ] {
        assert_eq!(
            a.parse_command(command),
            Err("usage: /memory [edit|tidy]".to_string())
        );
    }
}

#[test]
fn memory_tool_is_offered_outside_incognito_only() {
    let mut a = app_with_key();
    let has_memory = |a: &App| a.toolbox.defs().iter().any(|d| d.name == "memory");
    assert!(has_memory(&a));
    a.execute(AppCommand::Incognito { on: true }).unwrap();
    assert!(!has_memory(&a));
}

#[tokio::test]
async fn history_carries_markdown_images_as_data_urls_for_vision_models() {
    let mut a = app_with_key();
    let s =
        a.db.create_session("t", "vis/model", &a.active_space.id, "chat")
            .unwrap();
    let dir = a.space.files_dir(&a.active_space.name);
    std::fs::create_dir_all(&dir).unwrap();
    let png_path = dir.join("t.png");
    std::fs::write(
        &png_path,
        crate::app::transcribe::encode_png(1, 1, &[0, 0, 0, 255]).unwrap(),
    )
    .unwrap();
    let content = "what is ![this](t.png)?";
    a.db.add_user_message(&s.id, content).unwrap();
    a.session = Some(s.clone());
    a.messages = a.db.load_messages(&s.id).unwrap();
    a.models = vec![
        Model {
            id: "vis/model".into(),
            name: "v".into(),
            reasoning_efforts: Vec::new(),
            context_length: None,
            supports_images: true,
            supports_image_generation: false,
            supports_video_generation: false,
            backend: BackendTag::OpenRouter,
            pricing: None,
            aliases: Vec::new(),
        },
        Model {
            id: "txt/model".into(),
            name: "t".into(),
            reasoning_efforts: Vec::new(),
            context_length: None,
            supports_images: false,
            supports_image_generation: false,
            supports_video_generation: false,
            backend: BackendTag::OpenRouter,
            pricing: None,
            aliases: Vec::new(),
        },
    ];

    a.current_model = Some("vis/model".into());
    let h = a.build_history();
    let user = h.iter().find(|m| m.role == "user").unwrap();
    assert_eq!(user.images.len(), 1);
    assert!(user.images[0].starts_with("data:image/png;base64,"));

    a.current_model = Some("txt/model".into());
    let h = a.build_history();
    let user = h.iter().find(|m| m.role == "user").unwrap();
    assert!(user.images.is_empty());
    assert!(user.content.contains("![this](t.png)"));
}

#[tokio::test]
async fn space_images_are_chosen_by_content_not_extension() {
    let mut a = app_with_key();
    a.index.embedding_model.clear();
    let dir = a.space.files_dir(&a.active_space.name);
    std::fs::create_dir_all(&dir).unwrap();
    let png = crate::app::transcribe::encode_png(1, 1, &[0, 0, 0, 255]).unwrap();
    std::fs::write(dir.join("photo.dat"), &png).unwrap();
    std::fs::write(
        dir.join("report.png"),
        crate::extract::minimal_pdf(Some("TEXT")),
    )
    .unwrap();
    a.rescan_files();
    a.models = vec![Model {
        id: "vis/model".into(),
        name: "v".into(),
        reasoning_efforts: Vec::new(),
        context_length: None,
        supports_images: true,
        supports_image_generation: false,
        supports_video_generation: false,
        backend: BackendTag::OpenRouter,
        pricing: None,
        aliases: Vec::new(),
    }];
    a.current_model = Some("vis/model".into());
    let history = a.build_history();
    let with_images: Vec<_> = history.iter().filter(|m| !m.images.is_empty()).collect();
    assert_eq!(with_images.len(), 1);
    assert_eq!(
        with_images[0].images.len(),
        1,
        "the PDF named .png is not an image"
    );
    assert!(with_images[0].content.contains("photo.dat"));
    assert!(!with_images[0].content.contains("report.png"));
}

#[test]
fn tool_call_events_persist_and_replay_into_history() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let space = a.active_space.id.clone();
    let s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    a.session = Some(s.clone());
    a.on_stream_event(crate::provider::StreamEvent::ToolCall {
        id: "call_search".into(),
        reasoning: None,
        assistant_content: None,
        step_start: true,
        name: "search_files".into(),
        arguments: r#"{"query":"q3 revenue"}"#.into(),
        result: "report.pdf (page 3): revenue grew".into(),
    })
    .unwrap();

    assert_eq!(a.messages.last().unwrap().role, "tool_call");
    let stored = a.db.load_messages(&s.id).unwrap();
    assert_eq!(stored.last().unwrap().role, "tool_call");
    assert!(stored.last().unwrap().content.contains("q3 revenue"));

    let h = a.build_history();
    assert!(h.iter().all(|m| m.role != "tool_call"));
    let assistant = h
        .iter()
        .find(|m| m.role == "assistant" && m.tool_calls.is_some())
        .expect("assistant tool_calls message");
    let call = &assistant.tool_calls.as_ref().unwrap()[0];
    assert_eq!(call.name, "search_files");
    assert!(call.arguments.contains("q3 revenue"));
    let tool_msg = h
        .iter()
        .find(|m| m.role == "tool" && m.tool_call_id == Some(call.id.clone()))
        .expect("matching tool result message");
    assert!(tool_msg.content.contains("revenue grew"));
}

#[test]
fn parallel_tool_call_rows_replay_as_one_lossless_assistant_batch() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let space = a.active_space.id.clone();
    let s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    a.session = Some(s);

    for (id, name, result, reasoning) in [
        ("call_a", "search", "first result", Some("think once")),
        ("call_b", "read_file", "second result", None),
    ] {
        a.on_stream_event(crate::provider::StreamEvent::ToolCall {
            id: id.into(),
            reasoning: reasoning.map(str::to_string),
            assistant_content: (id == "call_a").then(|| "visible fragment".to_string()),
            step_start: id == "call_a",
            name: name.into(),
            arguments: "{}".into(),
            result: result.into(),
        })
        .unwrap();
    }

    let history = a.build_history();
    let assistant = history
        .iter()
        .find(|m| m.role == "assistant" && m.tool_calls.is_some())
        .expect("parallel assistant batch");
    let calls = assistant.tool_calls.as_ref().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].id, "call_a");
    assert_eq!(calls[1].id, "call_b");
    assert_eq!(assistant.reasoning_content.as_deref(), Some("think once"));
    assert_eq!(assistant.content, "visible fragment");
    assert_eq!(
        history
            .iter()
            .filter(|m| m.role == "tool")
            .map(|m| m.tool_call_id.as_deref())
            .collect::<Vec<_>>(),
        vec![Some("call_a"), Some("call_b")]
    );
}

#[test]
fn research_stage_rows_are_never_replayed_into_history() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let space = a.active_space.id.clone();
    let s = a.db.create_session("t", "a/one", &space, "chat").unwrap();
    a.session = Some(s.clone());
    a.db.add_research_stage_message(&s.id, "planning…").unwrap();
    a.messages = a.db.load_messages(&s.id).unwrap();

    let h = a.build_history();
    assert!(h.iter().all(|m| m.role != "research_stage"));
    assert!(h.iter().all(|m| !m.content.contains("planning…")));
}

#[test]
#[allow(clippy::too_many_lines)]
fn tool_call_summaries_name_the_interesting_argument() {
    use crate::app::tool_call_summary;
    assert_eq!(
        tool_call_summary("search_files", r#"{"query":"q3"}"#, "a\nb\nc"),
        "search_files \"q3\" → 3 hits"
    );
    assert_eq!(
        tool_call_summary("search_files", r#"{"query":"q3"}"#, "no matches"),
        "search_files \"q3\" → no hits"
    );
    assert_eq!(
        tool_call_summary(
            "read_file",
            r#"{"name":"r.pdf"}"#,
            "r.pdf (lines 1-200 of 831):\n…"
        ),
        "read_file r.pdf → r.pdf (lines 1-200 of 831)"
    );
    assert_eq!(
        tool_call_summary(
            "write_file",
            r#"{"app":"deck","path":"index.html","content":"12345"}"#,
            "wrote"
        ),
        "write_file deck/index.html (5 bytes)"
    );
    assert_eq!(
        tool_call_summary("edit_file", r#"{"app":"a","path":"b.js"}"#, "ok"),
        "edit_file a/b.js"
    );
    assert_eq!(
        tool_call_summary("skill", r#"{"name":"commit"}"#, "…"),
        "skill commit"
    );
    assert_eq!(
        tool_call_summary(
            "install_skill",
            r#"{"source":"anthropics/skills/pdf"}"#,
            "installed skill 'pdf' — load it with the skill tool"
        ),
        "install_skill anthropics/skills/pdf → installed skill 'pdf' — load it with the skill tool"
    );
    assert_eq!(
        tool_call_summary(
            "run_script",
            r#"{"skill":"pdf","script":"scripts/fill.py"}"#,
            "ok"
        ),
        "run_script pdf/scripts/fill.py"
    );
    assert_eq!(
        tool_call_summary(
            "install_packages",
            r#"{"packages":["pillow","requests"],"skill":"pdf"}"#,
            "ok"
        ),
        "install_packages pillow requests → pdf"
    );
    assert_eq!(
        tool_call_summary("skills", r#"{"action":"load","name":"commit"}"#, "…"),
        "skills/load commit"
    );
    assert_eq!(
        tool_call_summary(
            "skills",
            r#"{"action":"install","source":"anthropics/skills/pdf"}"#,
            "installed"
        ),
        "skills/install anthropics/skills/pdf"
    );
    assert_eq!(
        tool_call_summary(
            "scripts",
            r#"{"action":"run","path":"fill.py","space":true}"#,
            "ok"
        ),
        "scripts/run fill.py"
    );
    assert_eq!(
        tool_call_summary(
            "scripts",
            r#"{"action":"python","code":"print(1)","name":"x.py"}"#,
            "ok"
        ),
        "scripts/python x.py"
    );
    assert_eq!(
        tool_call_summary(
            "app",
            r#"{"action":"write","app":"deck","path":"index.html","content":"<h1>hi</h1>"}"#,
            "wrote"
        ),
        "app/write deck"
    );
    assert_eq!(
        tool_call_summary(
            "media",
            r#"{"action":"generate_video","prompt":"a red fox"}"#,
            "ok"
        ),
        "media/generate_video a red fox"
    );
    let long = format!(r#"{{"x":"{}"}}"#, "y".repeat(100));
    assert!(tool_call_summary("mystery", &long, "").ends_with('…'));
}

#[test]
fn swarm_progress_and_errors_are_visible_in_transcript() {
    let mut a = app_with_key();
    let space = a.active_space.id.clone();
    let s =
        a.db.create_session("swarm", "a/one", &space, "chat")
            .unwrap();
    let sid = s.id.clone();
    a.session = Some(s);

    a.on_swarm_update(Some((
        sid.clone(),
        super::swarm::SwarmUpdate::Progress(
            "round 1/4 · persona 1/3 — Skeptic is responding".into(),
        ),
    )));
    assert!(
        a.messages
            .iter()
            .any(|m| { m.role == "research_stage" && m.content.contains("Skeptic is responding") })
    );

    a.on_swarm_update(Some((
        sid.clone(),
        super::swarm::SwarmUpdate::Error("backend failed".into()),
    )));
    assert!(
        a.messages
            .iter()
            .any(|m| { m.role == "error" && m.content.contains("backend failed") })
    );

    a.on_swarm_update(Some((
        sid.clone(),
        super::swarm::SwarmUpdate::Progress("round 1 complete".into()),
    )));
    assert!(
        a.messages
            .iter()
            .any(|m| { m.role == "error" && m.content.contains("backend failed") })
    );
    let stored = a.db.load_messages(&sid).unwrap();
    assert!(
        stored
            .iter()
            .any(|m| m.role == "error" && m.content.contains("backend failed"))
    );
}

#[test]
fn swarm_agents_show_in_agents_and_their_cost_lands_on_the_reply() {
    use super::swarm::SwarmUpdate;
    use crate::provider::{SubagentEvent, SubagentUpdate, Usage};
    let mut a = app_with_key();
    let space = a.active_space.id.clone();
    let s =
        a.db.create_session("swarm", "a/one", &space, "chat")
            .unwrap();
    let sid = s.id.clone();
    a.session = Some(s);
    a.swarm.session = Some(sid.clone());
    let agent = |id: &str, event| {
        SwarmUpdate::Subagent(Box::new(SubagentUpdate {
            id: id.into(),
            number: 1,
            event,
        }))
    };
    for id in ["draft-a", "draft-b"] {
        a.on_swarm_update(Some((
            sid.clone(),
            agent(
                id,
                SubagentEvent::Started {
                    prompt: format!("Draft {id} · which cache?"),
                    model: "a/one".into(),
                    writable: false,
                    max_steps: 8,
                },
            ),
        )));
    }
    a.on_swarm_update(Some((
        sid.clone(),
        agent(
            "draft-a",
            SubagentEvent::Round {
                step: 0,
                reasoning: None,
                content: "use redis".into(),
                calls: Vec::new(),
                usage: Some(Usage {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    total_tokens: 15,
                    cost: Some(0.25),
                    ..Default::default()
                }),
                secs: 1.0,
            },
        ),
    )));
    a.on_swarm_update(Some((
        sid.clone(),
        agent(
            "draft-a",
            SubagentEvent::Finished {
                error: None,
                review: None,
            },
        ),
    )));
    let runs = a.subagents_for(&sid);
    assert_eq!(runs.len(), 2);
    assert!(
        runs.iter()
            .any(|run| run.title() == "Draft draft-a · which cache?"
                && run.status == super::subagents::SubagentStatus::Done
                && run.cost == Some(0.25))
    );

    a.on_swarm_update(Some((
        sid.clone(),
        SwarmUpdate::Synthesis("use redis".into()),
    )));
    let reply = a.messages.last().unwrap();
    assert_eq!(reply.cost, Some(0.25));
    assert_eq!(reply.phrase.as_deref(), Some("Drafted"));
    let stored = a.db.load_messages(&sid).unwrap();
    assert_eq!(stored.last().unwrap().cost, Some(0.25));

    // The turn ending (or being stopped) settles any agent still running.
    a.on_swarm_update(None);
    let stuck = a
        .subagents_for(&sid)
        .into_iter()
        .find(|run| run.id == "draft-b")
        .unwrap();
    assert_eq!(stuck.status, super::subagents::SubagentStatus::Failed);
    assert!(a.swarm.session.is_none());
}

#[tokio::test]
async fn swarm_synthesis_triggers_post_reply_jobs_like_normal_chat() {
    let mut a = app_with_key();
    a.settings.compact_threshold = 0;
    a.current_model = Some("a/one".into());
    let space = a.active_space.id.clone();
    let s =
        a.db.create_session("hello", "a/one", &space, "chat")
            .unwrap();
    let sid = s.id.clone();
    a.session = Some(s);
    a.messages.push(Message {
        role: "user".into(),
        content: "what should we do?".into(),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });

    a.on_swarm_update(Some((
        sid,
        super::swarm::SwarmUpdate::Synthesis("balance speed and safety".into()),
    )));

    assert_eq!(
        a.messages.last().unwrap().content,
        "balance speed and safety"
    );
    assert!(a.title_rx.is_some());
}

#[test]
fn build_history_skips_persona_round_replies_but_keeps_synthesis() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    a.messages.push(Message {
        role: "user".into(),
        content: "what should we do?".into(),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });
    a.messages.push(Message {
        role: "assistant".into(),
        content: "ship it fast".into(),
        model: Some("a/one".into()),
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: Some("Optimist".into()),
        created_at: None,
    });
    a.messages.push(Message {
        role: "assistant".into(),
        content: "balance speed and safety".into(),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    });
    let history = a.build_history();
    let contents: Vec<&str> = history.iter().map(|m| m.content.as_str()).collect();
    assert!(!contents.iter().any(|c| c.contains("ship it fast")));
    assert!(contents.iter().any(|c| c.contains("what should we do?")));
    assert!(
        contents
            .iter()
            .any(|c| c.contains("balance speed and safety"))
    );
}

#[test]
fn every_catalog_command_parses() {
    let a = app_with_key();
    for c in super::COMMANDS {
        if let Err(e) = a.parse_command(c.name) {
            assert!(!e.contains("unknown command"), "/{}: {e}", c.name);
        }
    }
    assert_eq!(a.parse_command("help").unwrap(), AppCommand::OpenHelp);
}

#[test]
fn mode_command_switches_between_chat_and_agent_with_legacy_aliases() {
    let mut a = app_with_key();
    let root = std::env::temp_dir().join(format!("dugix-mode-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();

    assert_eq!(
        a.parse_command(&format!("mode agent {}", root.display()))
            .unwrap(),
        AppCommand::SetWorkMode {
            mode: WorkMode::Agent,
            root: Some(root.display().to_string())
        }
    );
    a.execute(AppCommand::SetWorkMode {
        mode: WorkMode::Agent,
        root: Some(root.display().to_string()),
    })
    .unwrap();
    assert_eq!(
        a.parse_command("mode auto").unwrap(),
        AppCommand::SetWorkMode {
            mode: WorkMode::Agent,
            root: Some(root.canonicalize().unwrap().display().to_string())
        }
    );
    assert_eq!(
        a.parse_command("mode chat").unwrap(),
        AppCommand::SetWorkMode {
            mode: WorkMode::Chat,
            root: None
        }
    );
    assert!(a.parse_command("mode bogus").is_err());

    // The old spellings still parse, even though the menu no longer lists them.
    assert!(matches!(
        a.parse_command("agent").unwrap(),
        AppCommand::SetWorkMode {
            mode: WorkMode::Agent,
            ..
        }
    ));
    assert!(matches!(
        a.parse_command("chat").unwrap(),
        AppCommand::SetWorkMode {
            mode: WorkMode::Chat,
            ..
        }
    ));
    assert_eq!(
        a.parse_command("auto").unwrap(),
        a.parse_command("agent").unwrap()
    );

    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn interactive_ui_is_advertised_only_by_capable_clients() {
    let mut a = app_with_key();
    a.base_system_prompt = "test baseline".into();
    assert!(!a.system_prompt().contains("dugix-ui"));
    let before = a.context_breakdown().system_tokens;
    a.interactive_ui = true;
    let extra = u64::try_from(crate::interactive::INSTRUCTIONS.chars().count() / 4).unwrap();
    assert!(a.context_breakdown().system_tokens >= before + extra.saturating_sub(1));
    assert!(a.system_prompt().contains("dugix-ui"));
    assert!(a.system_prompt().contains("Prefer interactive UI"));
    assert!(a.parse_command("play rps").is_err());
}

#[test]
fn scripted_terminal_app_command_is_removed_but_apps_remains_available() {
    let a = app_with_key();
    assert!(
        !super::COMMANDS
            .iter()
            .any(|command| command.name == "tuiapp")
    );
    for command in ["tuiapp", "tuiapp rps"] {
        assert!(a.parse_command(command).is_err(), "{command}");
    }
    assert_eq!(a.parse_command("apps").unwrap(), AppCommand::OpenApps);
}

#[test]
fn parse_command_maps_the_slash_catalog_into_the_seam() {
    let a = app_with_key();
    assert_eq!(a.parse_command("new").unwrap(), AppCommand::NewSession);
    assert!(a.parse_command("web").is_err());
    assert_eq!(
        a.parse_command("theme opaque").unwrap(),
        AppCommand::SetTheme {
            mode: "opaque".into()
        }
    );
    assert_eq!(
        a.parse_command("vim off").unwrap(),
        AppCommand::SetKeymap { mode: "off".into() }
    );
    assert_eq!(
        a.parse_command("motion off").unwrap(),
        AppCommand::SetMotion { mode: "off".into() }
    );
    assert_eq!(
        a.parse_command("research! rust async").unwrap(),
        AppCommand::RunResearch {
            topic: "rust async".into(),
            gated: false
        }
    );
    assert_eq!(
        a.parse_command("research").unwrap(),
        AppCommand::RunResearch {
            topic: String::new(),
            gated: true
        }
    );
    assert_eq!(
        a.parse_command("research kernels").unwrap(),
        AppCommand::RunResearch {
            topic: "kernels".into(),
            gated: true
        }
    );
    assert_eq!(
        a.parse_command("image").unwrap(),
        AppCommand::OpenFiles {
            tab: FilesTab::Images
        }
    );
    assert_eq!(
        a.parse_command("studio").unwrap(),
        AppCommand::OpenStudio { deck: None }
    );
    assert_eq!(
        a.parse_command("deck decks/talk.deck.json").unwrap(),
        AppCommand::OpenStudio {
            deck: Some("decks/talk.deck.json".into())
        }
    );
    assert_eq!(
        a.parse_command("watch").unwrap(),
        AppCommand::Watch { topic: None }
    );
    assert_eq!(
        a.parse_command("watch rust async").unwrap(),
        AppCommand::Watch {
            topic: Some("rust async".into())
        }
    );
    assert_eq!(
        a.parse_command("incognito").unwrap(),
        AppCommand::Incognito { on: true }
    );
    for (line, spec) in [
        ("local", ""),
        ("local off", "off"),
        ("ollama", "ollama"),
        ("edge0", "edge0"),
        ("mlx-serve", "mlx-serve"),
        (
            "mlx http://localhost:8080/v1",
            "mlx http://localhost:8080/v1",
        ),
    ] {
        assert_eq!(
            a.parse_command(line).unwrap(),
            AppCommand::ConfigureLocal { spec: spec.into() },
            "{line}"
        );
    }
    for (line, verb, runtime) in [
        ("local start", "start", ""),
        ("local stop edge0", "stop", "edge0"),
        ("edge0 stop", "stop", "edge0"),
        ("local status", "status", ""),
        ("local restart mlx", "restart", "mlx"),
        ("mlx-serve start", "start", "mlx-serve"),
        ("serve", "start", ""),
        ("serve ollama", "start", "ollama"),
    ] {
        assert_eq!(
            a.parse_command(line).unwrap(),
            AppCommand::LocalServer {
                verb: verb.into(),
                runtime: runtime.into()
            },
            "{line}"
        );
    }
    assert!(a.parse_command("nosuchcommand").is_err());
    for (command, action) in [
        ("harpoon", super::HarpoonAction::Open),
        ("recent", super::HarpoonAction::Open),
        ("harpoon 2", super::HarpoonAction::Jump(2)),
        ("harpoon pin 9", super::HarpoonAction::Pin(9)),
    ] {
        assert_eq!(
            a.parse_command(command).unwrap(),
            AppCommand::Harpoon { action }
        );
    }
    for command in ["harpoon 0", "harpoon 10", "harpoon pin", "harpoon pin 2 3"] {
        assert!(a.parse_command(command).is_err(), "{command}");
    }
    assert_eq!(
        a.parse_command("history").unwrap(),
        AppCommand::OpenSessionPicker
    );
}

#[test]
fn set_model_and_setting_commands_apply() {
    let mut a = app_with_key();
    a.execute(AppCommand::SetModel { id: "a/one".into() })
        .unwrap();
    assert_eq!(a.current_model.as_deref(), Some("a/one"));
    a.execute(AppCommand::SetSetting {
        key: "verbosity".into(),
        value: "caveman".into(),
    })
    .unwrap();
    assert_eq!(a.verbosity, "caveman");
    assert!(
        a.db.load_settings()
            .unwrap()
            .iter()
            .any(|(k, v)| k == "verbosity" && v == "caveman")
    );
}

#[test]
fn set_setting_fails_fast_on_unknown_keys_and_invalid_values() {
    let mut a = app_with_key();
    assert!(
        a.execute(AppCommand::SetSetting {
            key: "verbosityy".into(),
            value: "caveman".into(),
        })
        .is_err()
    );
    assert!(
        a.execute(AppCommand::SetSetting {
            key: "verbosity".into(),
            value: "shouty".into(),
        })
        .is_err()
    );
    assert!(
        a.execute(AppCommand::SetSetting {
            key: "temperature".into(),
            value: "hot".into(),
        })
        .is_err()
    );
    assert_eq!(a.verbosity, "concise");
}

#[test]
fn remote_images_setting_defaults_on_validates_and_persists() {
    let mut a = app_with_key();
    assert!(a.settings.remote_images);
    a.set_setting("remote_images", "off").unwrap();
    assert!(!a.settings.remote_images);
    assert!(
        a.db.load_settings()
            .unwrap()
            .iter()
            .any(|(k, v)| k == "remote_images" && v == "off")
    );
    assert!(a.set_setting("remote_images", "maybe").is_err());
    assert!(a.set_setting("remote_images", "1").is_err());
    assert!(!a.settings.remote_images, "rejected values change nothing");
    a.set_setting("remote_images", "on").unwrap();
    assert!(a.settings.remote_images);
}

#[test]
fn column_width_setting_defaults_auto_validates_and_persists() {
    let mut a = app_with_key();
    assert_eq!(a.settings.column_width, "auto");
    for good in ["full", "auto", "60", "140", "400"] {
        a.set_setting("column_width", good).unwrap();
        assert_eq!(a.settings.column_width, good);
    }
    for bad in [
        "", "59", "401", "wide", "-100", "+100", "1e2", "140 ", "100.5",
    ] {
        assert!(a.set_setting("column_width", bad).is_err(), "{bad:?}");
    }
    assert_eq!(
        a.settings.column_width, "400",
        "rejected values change nothing"
    );
    assert!(
        a.db.load_settings()
            .unwrap()
            .iter()
            .any(|(k, v)| k == "column_width" && v == "400")
    );
}

#[test]
fn popup_sizes_setting_validates_strictly_and_loads_leniently() {
    let mut a = app_with_key();
    assert_eq!(a.settings.popup_sizes, "");
    a.set_setting("popup_sizes", "settings:80x75,help:90x85")
        .unwrap();
    assert_eq!(a.settings.popup_sizes, "settings:80x75,help:90x85");
    a.set_setting("popup_sizes", "").unwrap();
    for bad in [
        "nope:80x75",
        "settings:19x75",
        "settings:80x101",
        "settings:80",
        "settings:80x",
        "settings:-80x75",
        "settings:80x75,",
        "settings:80x75,bogus:50x50",
    ] {
        assert!(a.set_setting("popup_sizes", bad).is_err(), "{bad:?}");
    }
    assert_eq!(a.settings.popup_sizes, "", "rejected values change nothing");

    a.db.set_setting(
        "popup_sizes",
        "settings:80x75,nope:50x50,help:5x50,help:90x85",
    )
    .unwrap();
    a.db.set_setting("column_width", "wide").unwrap();
    a.load_settings();
    assert_eq!(a.settings.popup_sizes, "settings:80x75,help:90x85");
    assert_eq!(
        a.settings.column_width, "auto",
        "an invalid width is ignored"
    );
}

#[test]
fn image_viewer_setting_defaults_auto_validates_and_survives_a_restart() {
    let root = std::env::temp_dir().join(format!("dugix-viewer-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("spaces")).unwrap();
    let path = root.join("dugix.db");
    let mut a = App::new(Db::open(&path).unwrap(), None, Space { root: root.clone() });
    assert_eq!(a.settings.image_viewer, "auto");
    for good in ["terminal", "system", "auto"] {
        a.set_setting("image_viewer", good).unwrap();
        assert_eq!(a.settings.image_viewer, good);
    }
    for bad in ["", "Terminal", "native", "on"] {
        assert!(a.set_setting("image_viewer", bad).is_err(), "{bad:?}");
    }
    assert_eq!(
        a.settings.image_viewer, "auto",
        "rejected values change nothing"
    );
    a.set_setting("image_viewer", "system").unwrap();
    drop(a);
    let mut b = App::new(Db::open(&path).unwrap(), None, Space { root: root.clone() });
    assert_eq!(b.settings.image_viewer, "system");
    b.db.set_setting("image_viewer", "hologram").unwrap();
    b.load_settings();
    assert_eq!(
        b.settings.image_viewer, "system",
        "an unknown value is ignored"
    );
    drop(b);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn view_command_carries_its_target_and_needs_one() {
    let a = app_with_key();
    assert_eq!(
        a.parse_command("view ~/pics/cat.png").unwrap(),
        AppCommand::OpenImage {
            target: "~/pics/cat.png".into()
        }
    );
    assert_eq!(
        a.parse_command("viewer https://example.com/a.png").unwrap(),
        AppCommand::OpenImage {
            target: "https://example.com/a.png".into()
        }
    );
    assert!(a.parse_command("view").unwrap_err().contains("usage"));
}

#[test]
fn popup_size_helpers_read_replace_and_remove_entries() {
    use super::{popup_size, with_popup_size};
    let sizes = with_popup_size("", "settings", Some((80, 75)));
    let sizes = with_popup_size(&sizes, "help", Some((90, 85)));
    assert_eq!(sizes, "settings:80x75,help:90x85");
    assert_eq!(popup_size(&sizes, "help"), Some((90, 85)));
    assert_eq!(popup_size(&sizes, "usage"), None);
    let sizes = with_popup_size(&sizes, "settings", Some((10, 200)));
    assert_eq!(sizes, "help:90x85,settings:20x100");
    assert_eq!(with_popup_size(&sizes, "help", None), "settings:20x100");
    assert_eq!(with_popup_size(&sizes, "nope", Some((50, 50))), sizes);
}

#[test]
fn popup_and_column_sizes_survive_a_restart() {
    let root = std::env::temp_dir().join(format!("dugix-sizes-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("spaces")).unwrap();
    let path = root.join("dugix.db");
    let mut a = App::new(Db::open(&path).unwrap(), None, Space { root: root.clone() });
    a.set_setting("column_width", "157").unwrap();
    a.set_setting("popup_sizes", "settings:80x75").unwrap();
    drop(a);
    let b = App::new(Db::open(&path).unwrap(), None, Space { root: root.clone() });
    assert_eq!(b.settings.column_width, "157");
    assert_eq!(
        super::popup_size(&b.settings.popup_sizes, "settings"),
        Some((80, 75))
    );
    drop(b);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn gate_in_another_session_never_swallows_typing_and_the_event_carries_its_session() {
    let mut a = app_with_key();
    let space = a.active_space.id.clone();
    let s_a =
        a.db.create_session("research A", "a/one", &space, "research")
            .unwrap();
    let s_b =
        a.db.create_session("chat B", "a/one", &space, "chat")
            .unwrap();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    while a.pop_pending_event().is_some() {}
    a.set_survey_gate(Some(SurveyGate {
        session_id: s_a.id.clone(),
        reply_tx: tx,
        phase: SurveyPhase::Clarify { round: 1 },
        prompt_role: "survey".to_string(),
        prompt_content: "q1?".to_string(),
    }));
    match a.pending_events.pop_front() {
        Some(AppEvent::Gate(Some(g))) => assert_eq!(g.session_id, s_a.id),
        _other => panic!("expected Gate(Some) event, got something else"),
    }
    a.switch_to_session_by_id(&s_b.id).unwrap();
    assert!(!a.survey_gate_targets_current_session());
    a.execute(AppCommand::Send {
        text: "hello B".to_string(),
    })
    .unwrap();
    let msg = a.messages.last().unwrap();
    assert_eq!(msg.role, "user");
    assert_eq!(msg.content, "hello B");
    assert_eq!(a.research.survey_gate.as_ref().unwrap().session_id, s_a.id);
}

#[test]
fn snapshot_serializes_sessions_models_settings_and_tasks() {
    let mut a = app_with_key();
    a.current_model = Some("a/one".into());
    let snap = a.snapshot().unwrap();
    let json = serde_json::to_string(&snap).unwrap();
    assert!(json.contains("\"sessions\""));
    assert!(json.contains("\"models\""));
    assert!(json.contains("\"settings\""));
    assert!(json.contains("\"tasks\""));
    assert!(json.contains("\"model\":\"a/one\""));
}

#[test]
fn cache_breakpoints_only_go_to_models_that_need_them() {
    assert!(crate::app::model_needs_cache_breakpoints(
        "anthropic/claude-sonnet-4"
    ));
    assert!(crate::app::model_needs_cache_breakpoints(
        "openrouter:anthropic/claude-opus-4.1"
    ));
    assert!(crate::app::model_needs_cache_breakpoints(
        "claude-3-5-haiku"
    ));
    for model in [
        "openai/gpt-5",
        "openai:gpt-5-mini",
        "deepseek/deepseek-v3",
        "google/gemini-2.5-pro",
    ] {
        assert!(
            !crate::app::model_needs_cache_breakpoints(model),
            "{model} caches automatically"
        );
    }
}

#[test]
fn explicit_cache_breakpoints_mark_the_stable_prefix() {
    let mut a = app_with_key();
    a.current_model = Some("anthropic/claude-sonnet-4".to_string());
    let message = |role: &str, content: &str| Message {
        role: role.into(),
        content: content.into(),
        model: None,
        reasoning: None,
        tokens: None,
        secs: None,
        cost: None,
        phrase: None,
        persona: None,
        created_at: None,
    };
    a.messages = vec![
        message("user", "first"),
        message("assistant", "answer"),
        message("user", "second"),
    ];
    let history = a.build_history();
    let marked: Vec<usize> = history
        .iter()
        .enumerate()
        .filter(|(_, m)| m.cache_breakpoint)
        .map(|(i, _)| i)
        .collect();
    assert_eq!(marked, vec![0, history.len() - 2], "history: {history:?}");
    let wire = serde_json::to_value(&history[0]).expect("serializes");
    assert_eq!(
        wire["content"][0]["cache_control"],
        serde_json::json!({"type": "ephemeral"})
    );

    a.current_model = Some("openai/gpt-5".to_string());
    let history = a.build_history();
    assert!(history.iter().all(|m| !m.cache_breakpoint));
    let wire = serde_json::to_value(&history[0]).expect("serializes");
    assert!(wire["content"].is_string(), "wire: {wire}");
}

#[test]
fn turn_cache_reports_the_turn_not_its_last_request() {
    use crate::app::CacheTally;
    use crate::provider::{PromptConvention, Usage};
    let mut tally = CacheTally::default();
    for (prompt, read) in [(1000u64, 0u64), (1200, 900), (1400, 1260)] {
        tally.observe(&Usage {
            prompt_tokens: prompt,
            cache_read_tokens: read,
            prompt_convention: PromptConvention::Inclusive,
            ..Default::default()
        });
    }
    let rate = tally.rate().expect("rateable turn");
    assert!((rate - 2160.0 / 3600.0).abs() < 1e-9, "rate: {rate}");
    assert!(!tally.is_partial());

    tally.observe(&Usage {
        prompt_tokens: 5000,
        prompt_convention: PromptConvention::Unknown,
        ..Default::default()
    });
    assert!(tally.is_partial());
    assert_eq!(tally.unrated_requests, 1);
    let after = tally.rate().expect("still rateable");
    assert!(
        (after - 2160.0 / 3600.0).abs() < 1e-9,
        "rate moved: {after}"
    );
}

fn user_command_app() -> App {
    let mut app = app_with_key();
    app.interactive_ui = true;
    app.work_mode = WorkMode::Agent;
    // Keep captured commands isolated from the developer's shell startup.
    app.user_command
        .shell
        .set(crate::usershell::UserShell {
            shell: "/bin/sh".into(),
            snapshot: None,
            path: std::env::var("PATH").unwrap_or_default(),
            names: Vec::new(),
            warning: None,
        })
        .unwrap();
    app
}

#[tokio::test]
async fn user_commands_are_refused_in_chat_mode() {
    let mut app = user_command_app();
    app.work_mode = WorkMode::Chat;
    app.execute(AppCommand::RunUserCommand { cmd: "ls".into() })
        .unwrap();
    assert_eq!(app.last_status(), "! commands run in agent mode");
    assert!(!app.user_command_running());
    assert!(app.session.is_none(), "no session or row is created");
    assert!(app.messages.is_empty());
    app.execute(AppCommand::RecordUserCommand {
        cmd: "vim x".into(),
        exit: Some(0),
        started: true,
    })
    .unwrap();
    assert_eq!(app.last_status(), "! commands run in agent mode");
    assert!(app.session.is_none());
    assert!(app.messages.is_empty());
}

fn insert_chat_task(app: &mut App, session_id: &str) {
    let abort = tokio::spawn(async {}).abort_handle();
    app.chat_tasks.insert(
        1,
        ChatTask {
            id: 1,
            session_id: session_id.to_string(),
            session_title: "chat".into(),
            space_id: app.active_space.id.clone(),
            model: "a/one".into(),
            model_id: "a/one".into(),
            backend: BackendTag::OpenRouter,
            incognito: app.incognito,
            buffer: String::new(),
            thinking: String::new(),
            tool_status: None,
            running_tools: Vec::new(),
            usage: None,
            usage_row_id: None,
            started: std::time::Instant::now(),
            thinking_idx: 0,
            spinner_color: SpinnerColor::Green,
            abort,
        },
    );
}

async fn finish_captured_command(app: &mut App) -> String {
    let mut status = String::new();
    loop {
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), app.next_event())
            .await
            .unwrap();
        match event {
            AppEvent::Status(text) => status = text,
            AppEvent::HistoryInvalidated => break,
            _ => {}
        }
    }
    while let Some(event) = app.pop_pending_event() {
        if let AppEvent::Status(text) = event {
            status = text;
        }
    }
    status
}

#[tokio::test]
async fn captured_user_command_stores_its_output_and_replays_as_a_user_message() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    app.execute(AppCommand::RunUserCommand {
        cmd: "echo hello; echo oops >&2; exit 3".into(),
    })
    .unwrap();
    assert_eq!(
        app.last_status(),
        "running: echo hello; echo oops >&2; exit 3"
    );
    assert_eq!(
        finish_captured_command(&mut app).await,
        "ran: echo hello; echo oops >&2; exit 3 · exit 3"
    );
    let row = app.messages.last().unwrap();
    assert_eq!(row.role, "user_command");
    let content: serde_json::Value = serde_json::from_str(&row.content).unwrap();
    let cwd = app.user_command_cwd().display().to_string();
    assert_eq!(content["cmd"], "echo hello; echo oops >&2; exit 3");
    assert_eq!(content["cwd"], cwd.as_str());
    assert_eq!(content["exit"], 3);
    assert_eq!(content["output"], "hello\noops\n");
    assert_eq!(content["interactive"], false);
    let session = app.session.as_ref().unwrap().id.clone();
    assert_eq!(
        app.db.load_messages(&session).unwrap().last().unwrap().role,
        "user_command"
    );
    let history = app.build_history();
    let replay = history.last().unwrap();
    assert_eq!(replay.role, "user");
    assert_eq!(
        replay.content,
        format!(
            "I ran `echo hello; echo oops >&2; exit 3` in {cwd} (exit 3):\n```\nhello\noops\n```"
        )
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn user_command_directory_persists_and_session_switches_reset_it() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    let default = app.user_command_cwd().canonicalize().unwrap();
    std::fs::create_dir(default.join("sub")).unwrap();
    app.run_user_command("cd sub".into()).unwrap();
    finish_captured_command(&mut app).await;
    assert_eq!(app.user_command_cwd(), default.join("sub"));
    let first: serde_json::Value =
        serde_json::from_str(&app.messages.last().unwrap().content).unwrap();
    assert_eq!(first["cwd"], crate::usershell::display_dir(&default));
    app.run_user_command("cd missing".into()).unwrap();
    finish_captured_command(&mut app).await;
    assert_eq!(app.user_command_cwd(), default.join("sub"));
    app.run_user_command("pwd; exit 7".into()).unwrap();
    finish_captured_command(&mut app).await;
    let row: serde_json::Value =
        serde_json::from_str(&app.messages.last().unwrap().content).unwrap();
    assert_eq!(
        row["output"],
        format!("{}\n", default.join("sub").display())
    );
    assert_eq!(
        row["cwd"],
        crate::usershell::display_dir(&default.join("sub"))
    );
    assert_eq!(row["exit"], 7);
    let session = app.session.as_ref().unwrap().id.clone();
    app.new_session();
    assert_eq!(app.user_command_cwd(), default);
    app.switch_to_session_by_id(&session).unwrap();
    assert_eq!(app.user_command_cwd(), default);
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn user_command_directory_resets_on_work_mode_workspace_and_space_changes() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    let workspace = test_space().root;
    std::fs::create_dir_all(workspace.join("sub")).unwrap();
    app.execute(AppCommand::SetWorkMode {
        mode: WorkMode::Agent,
        root: Some(workspace.to_string_lossy().into_owned()),
    })
    .unwrap();
    app.run_user_command("cd sub".into()).unwrap();
    finish_captured_command(&mut app).await;
    assert_eq!(
        app.user_command_cwd(),
        workspace.join("sub").canonicalize().unwrap()
    );
    assert_eq!(
        app.workspace.as_ref().unwrap().root(),
        workspace.canonicalize().unwrap()
    );
    app.execute(AppCommand::SetWorkMode {
        mode: WorkMode::Chat,
        root: None,
    })
    .unwrap();
    assert!(app.user_command.dir.is_none());
    app.execute(AppCommand::SetWorkMode {
        mode: WorkMode::Agent,
        root: Some(workspace.to_string_lossy().into_owned()),
    })
    .unwrap();
    app.run_user_command("cd sub".into()).unwrap();
    finish_captured_command(&mut app).await;
    app.db.create_space("other").unwrap();
    app.execute(AppCommand::SwitchSpace {
        name: "other".into(),
    })
    .unwrap();
    assert!(app.user_command.dir.is_none());
    assert_eq!(
        app.user_command_cwd(),
        app.space.space_dir("other").canonicalize().unwrap()
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(workspace).unwrap();
}

#[tokio::test]
async fn a_finished_command_cannot_change_a_different_sessions_directory() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    let default = app.user_command_cwd();
    std::fs::create_dir(default.join("sub")).unwrap();
    app.run_user_command("cd sub; sleep 0.1".into()).unwrap();
    app.new_session();
    finish_captured_command(&mut app).await;
    assert_eq!(app.user_command_cwd(), default);
    assert!(app.messages.is_empty());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn shell_setup_failure_is_reported_only_once_and_commands_still_run() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    app.user_command.shell = std::sync::Arc::new(tokio::sync::OnceCell::new());
    app.user_command
        .shell
        .set(crate::usershell::UserShell {
            shell: "/bin/sh".into(),
            snapshot: None,
            path: String::new(),
            names: Vec::new(),
            warning: Some("shell setup timed out".into()),
        })
        .unwrap();
    app.run_user_command("echo first".into()).unwrap();
    assert_eq!(
        finish_captured_command(&mut app).await,
        "! runs without your shell setup · shell setup timed out"
    );
    app.run_user_command("echo second".into()).unwrap();
    assert_eq!(
        finish_captured_command(&mut app).await,
        "ran: echo second · exit 0"
    );
    assert_eq!(app.messages.len(), 2);
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn terminal_programs_are_not_started_or_recorded() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    for word in [
        "vim", "nvim", "nano", "less", "more", "top", "htop", "man", "ssh",
    ] {
        app.run_user_command(format!("{word} ignored")).unwrap();
        assert_eq!(
            app.last_status(),
            format!("!{word} needs a terminal · run it outside dugix")
        );
        assert!(app.session.is_none());
        assert!(app.user_command.rx.is_none());
    }
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn captured_user_command_scrubs_saved_secrets() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    app.saved.host_token = Some("hosttoken-0123456789abcdef".into());
    app.execute(AppCommand::RunUserCommand {
        cmd: "printf 'token=hosttoken-%s\\n' 0123456789abcdef".into(),
    })
    .unwrap();
    finish_captured_command(&mut app).await;
    let content: serde_json::Value =
        serde_json::from_str(&app.messages.last().unwrap().content).unwrap();
    assert_eq!(content["output"], "token=[REDACTED]\n");
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn captured_user_command_streams_before_exit_and_redacts_secrets_split_across_reads() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    let dir = app.user_command_cwd();
    let started = dir.join("started");
    let part2 = dir.join("part2");
    let part3 = dir.join("part3");
    let done = dir.join("done");
    app.saved.host_token = Some("hosttoken-0123456789abcdef".into());
    let cmd = "touch started; \
               printf 'before hosttoken-0123'; \
               while [ ! -e part2 ]; do sleep 0.02; done; \
               printf '456789abcdef\\napi=sk-proj-Abc123'; \
               while [ ! -e part3 ]; do sleep 0.02; done; \
               printf 'def456ghi789jkl012\\n'; \
               printf 'stderr-line\\n' >&2; \
               while [ ! -e done ]; do sleep 0.02; done";
    app.execute(AppCommand::RunUserCommand { cmd: cmd.into() })
        .unwrap();

    // Command card is populated before the subprocess is launched.
    assert!(app.user_command_running());
    assert!(!started.exists(), "subprocess launched before first poll");
    let live = app.active_user_command().expect("live user command");
    assert_eq!(live.cmd, cmd);
    assert!(live.output.is_empty());

    // Wait for read 1: safe prefix arrives, split saved secret prefix is withheld.
    loop {
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), app.next_event())
            .await
            .unwrap();
        if matches!(event, AppEvent::UserCommandOutput)
            && app
                .active_user_command()
                .is_some_and(|live| live.output.contains("before "))
        {
            break;
        }
    }
    assert!(started.exists());
    assert!(app.user_command_running());
    let output1 = app.active_user_command().unwrap().output.clone();
    assert_eq!(output1, "before ");
    assert!(!output1.contains("hosttoken"));

    // Release read 2: saved secret completes across reads -> redacted; partial sk- key withheld.
    std::fs::write(&part2, "").unwrap();
    loop {
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), app.next_event())
            .await
            .unwrap();
        if matches!(event, AppEvent::UserCommandOutput)
            && app
                .active_user_command()
                .is_some_and(|live| live.output.contains("api="))
        {
            break;
        }
    }
    assert!(app.user_command_running());
    let output2 = app.active_user_command().unwrap().output.clone();
    assert_eq!(output2, "before [REDACTED]\napi=");
    assert!(!output2.contains("hosttoken-0123456789abcdef"));
    assert!(!output2.contains("sk-proj-Abc123"));

    // Release read 3: sk- secret completes across reads and stderr streams before exit.
    std::fs::write(&part3, "").unwrap();
    loop {
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), app.next_event())
            .await
            .unwrap();
        if matches!(event, AppEvent::UserCommandOutput)
            && app
                .active_user_command()
                .is_some_and(|live| live.output.contains("stderr-line"))
        {
            break;
        }
    }
    assert!(app.user_command_running());
    let output3 = app.active_user_command().unwrap().output.clone();
    assert_eq!(output3, "before [REDACTED]\napi=[REDACTED]\nstderr-line\n");
    assert!(!output3.contains("hosttoken-0123456789abcdef"));
    assert!(!output3.contains("sk-proj-Abc123def456ghi789jkl012"));

    // Let the subprocess exit and verify only one final saved row remains.
    std::fs::write(&done, "").unwrap();
    finish_captured_command(&mut app).await;
    assert!(!app.user_command_running());
    assert!(app.active_user_command().is_none());
    assert_eq!(
        app.messages
            .iter()
            .filter(|m| m.role == "user_command")
            .count(),
        1
    );
    let content: serde_json::Value =
        serde_json::from_str(&app.messages.last().unwrap().content).unwrap();
    assert_eq!(
        content["output"],
        "before [REDACTED]\napi=[REDACTED]\nstderr-line\n"
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn captured_user_command_preserves_output_limits_while_streaming_and_on_exit() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    let done = app.user_command_cwd().join("done");
    let cmd = "perl -e 'print \"H\" x 70000; print \"M\" x 40000; print \"T\" x 70000; \
               STDOUT->flush();'; \
               while [ ! -e done ]; do sleep 0.02; done";
    app.execute(AppCommand::RunUserCommand { cmd: cmd.into() })
        .unwrap();
    loop {
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), app.next_event())
            .await
            .unwrap();
        if matches!(event, AppEvent::UserCommandOutput)
            && app.active_user_command().is_some_and(|live| {
                live.output.contains("omitted") && live.output.ends_with("TTTT")
            })
        {
            break;
        }
    }
    assert!(app.user_command_running());
    let live_output = &app.active_user_command().unwrap().output;
    assert!(
        live_output.chars().count() <= 8_000,
        "{}",
        live_output.len()
    );
    assert!(live_output.starts_with("HHHH"));
    assert!(live_output.ends_with("TTTT"));
    assert!(live_output.contains("characters omitted"));

    std::fs::write(&done, "").unwrap();
    finish_captured_command(&mut app).await;
    assert_eq!(app.messages.len(), 1);
    let content: serde_json::Value = serde_json::from_str(&app.messages[0].content).unwrap();
    let saved_output = content["output"].as_str().unwrap();
    assert!(saved_output.chars().count() <= 8_000);
    assert!(saved_output.starts_with("HHHH"));
    assert!(saved_output.ends_with("TTTT"));
    assert!(saved_output.contains("characters omitted"));
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn user_commands_are_refused_headless_and_while_a_reply_streams() {
    let mut app = app_with_key();
    app.work_mode = WorkMode::Agent;
    let root = app.space.root.clone();
    for command in [
        AppCommand::RunUserCommand { cmd: "ls".into() },
        AppCommand::RecordUserCommand {
            cmd: "sudo true".into(),
            exit: Some(0),
            started: true,
        },
    ] {
        app.execute(command).unwrap();
        assert_eq!(app.last_status(), "!commands run only in the terminal UI");
    }
    assert!(app.session.is_none());
    assert!(app.user_command.rx.is_none());
    app.interactive_ui = true;
    let session = app
        .db
        .create_session("chat", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.session = Some(session.clone());
    insert_chat_task(&mut app, &session.id);
    app.execute(AppCommand::RunUserCommand { cmd: "ls".into() })
        .unwrap();
    let (sets, status) = app.drain_ui_events();
    assert_eq!(status, "wait — response still streaming");
    assert_eq!(sets, vec!["!ls".to_string()]);
    assert!(app.user_command.rx.is_none());
    assert!(app.messages.is_empty());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn incognito_user_commands_stay_in_memory() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    app.incognito = true;
    app.execute(AppCommand::RunUserCommand {
        cmd: "echo private".into(),
    })
    .unwrap();
    finish_captured_command(&mut app).await;
    app.execute(AppCommand::RecordUserCommand {
        cmd: "ssh host".into(),
        exit: Some(0),
        started: true,
    })
    .unwrap();
    let session = app.session.as_ref().unwrap().id.clone();
    assert_eq!(
        app.messages
            .iter()
            .filter(|message| message.role == "user_command")
            .count(),
        2
    );
    assert!(app.db.load_messages(&session).unwrap().is_empty());
    assert!(app.db.get_session(&session).unwrap().is_none());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn recorded_interactive_command_keeps_only_its_command_and_exit_code() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    app.execute(AppCommand::RecordUserCommand {
        cmd: "sudo make install".into(),
        exit: Some(1),
        started: true,
    })
    .unwrap();
    assert_eq!(app.last_status(), "ran: sudo make install · exit 1");
    let row = app.messages.last().unwrap();
    assert_eq!(row.role, "user_command");
    let content: serde_json::Value = serde_json::from_str(&row.content).unwrap();
    assert_eq!(content["exit"], 1);
    assert_eq!(content["interactive"], true);
    assert_eq!(
        content["output"],
        "(interactive — output not captured; paste anything relevant)"
    );
    let session = app.session.as_ref().unwrap().id.clone();
    assert_eq!(app.db.load_messages(&session).unwrap().len(), 1);
    let replay = app.build_history().pop().unwrap();
    assert_eq!(replay.role, "user");
    assert!(
        replay.content.starts_with("I ran `sudo make install` in "),
        "{}",
        replay.content
    );
    assert!(
        replay
            .content
            .ends_with("(exit 1):\n(interactive — output not captured; paste anything relevant)"),
        "{}",
        replay.content
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn propose_command_tool_call_sets_the_proposal_and_its_reason() {
    let mut app = user_command_app();
    let root = app.space.root.clone();
    let session = app
        .db
        .create_session("chat", "a/one", &app.active_space.id, "chat")
        .unwrap();
    app.session = Some(session.clone());
    insert_chat_task(&mut app, &session.id);
    while app.pop_pending_event().is_some() {}
    app.on_chat_event(
        1,
        StreamEvent::ToolCall {
            id: "call_1".into(),
            reasoning: None,
            assistant_content: None,
            step_start: true,
            name: "propose_command".into(),
            arguments: r#"{"cmd":"sudo make install","reason":"installs into /usr/local"}"#
                .into(),
            result: "proposed to the user: !sudo make install · wait for them to run it; its output will appear in the conversation".into(),
        },
    )
    .unwrap();
    assert_eq!(
        app.approvals.proposed_command.as_deref(),
        Some("!sudo make install")
    );
    assert_eq!(app.last_status(), "installs into /usr/local");
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn request_workspace_switches_to_agent_mode_only_after_an_approved_turn() {
    for decision in [Decision::Allow, Decision::Deny] {
        let mut app = app_with_key();
        let root = app.space.root.clone();
        let workspace = test_space().root;
        std::fs::create_dir_all(&workspace).unwrap();
        app.interactive_approvals = true;
        app.refresh_toolbox();
        assert!(
            app.toolbox
                .defs()
                .iter()
                .any(|def| def.name == "request_workspace")
        );
        let session = app
            .db
            .create_session("chat", "a/one", &app.active_space.id, "chat")
            .unwrap();
        app.session = Some(session.clone());
        insert_chat_task(&mut app, &session.id);
        while app.pop_pending_event().is_some() {}
        let arguments = serde_json::json!({
            "root": workspace.display().to_string(),
            "reason": "to run the tests",
        })
        .to_string();
        let toolbox = Arc::clone(&app.toolbox);
        let call_arguments = arguments.clone();
        let call =
            tokio::spawn(async move { toolbox.run("request_workspace", &call_arguments).await });
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
            .await
            .unwrap();
        assert!(
            matches!(event, AppEvent::Status(status) if status == "approval needed · request_workspace agent")
        );
        assert_eq!(
            app.approvals.pending_request.as_ref().unwrap().summary,
            format!(
                "switch this session to agent mode in {}\nto run the tests",
                workspace.display()
            )
        );
        app.execute(AppCommand::Approve { decision }).unwrap();
        let (result, _) = call.await.unwrap();
        app.on_chat_event(
            1,
            StreamEvent::ToolCall {
                id: "call_1".into(),
                reasoning: None,
                assistant_content: None,
                step_start: true,
                name: "request_workspace".into(),
                arguments,
                result,
            },
        )
        .unwrap();
        assert_eq!(app.work_mode, WorkMode::Chat, "never mid-turn");
        app.on_chat_event(1, StreamEvent::Done).unwrap();
        if decision == Decision::Allow {
            assert_eq!(app.work_mode, WorkMode::Agent);
            assert_eq!(
                app.workspace.as_ref().unwrap().root(),
                workspace.canonicalize().unwrap()
            );
        } else {
            assert_eq!(app.work_mode, WorkMode::Chat);
            assert!(app.workspace.is_none());
        }
        assert!(app.queued_workspace.is_none());
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(workspace).unwrap();
    }
}

#[tokio::test]
async fn retry_keeps_user_command_rows_and_replaces_only_the_reply_after_them() {
    let mut a = app_with_reply();
    let sid = a.session.as_ref().unwrap().id.clone();
    let row = r#"{"cmd":"cargo test","cwd":"/w","exit":101,"started":true,"output":"failed","interactive":false}"#;
    a.db.add_user_command_message(&sid, row).unwrap();
    a.messages = a.db.load_messages(&sid).unwrap();
    a.run_command("retry").unwrap();
    assert_eq!(
        a.last_status(),
        "nothing to retry — no reply after the last user message"
    );
    assert!(!a.is_streaming());
    assert_eq!(a.db.load_messages(&sid).unwrap().len(), 3);

    a.db.add_assistant_message(&sid, "fixed it", None, None, None, None, None, None)
        .unwrap();
    a.messages = a.db.load_messages(&sid).unwrap();
    a.run_command("retry").unwrap();
    let stored = a.db.load_messages(&sid).unwrap();
    for messages in [&a.messages, &stored] {
        let roles: Vec<_> = messages.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(roles, ["user", "assistant", "user_command"]);
    }
    assert!(a.is_streaming());
    assert!(
        a.build_history()
            .last()
            .unwrap()
            .content
            .starts_with("I ran `cargo test` in /w (exit 101):")
    );
    a.stop_stream().unwrap();
}

fn queued_request(
    sender: &mpsc::UnboundedSender<(ApprovalRequest, oneshot::Sender<Decision>)>,
    action: &str,
    summary: &str,
) -> (ApprovalRequest, oneshot::Receiver<Decision>) {
    let request = ApprovalRequest {
        tool: "fs".into(),
        class: None,
        detail: None,
        action: action.into(),
        summary: summary.into(),
        allow_session: true,
    };
    let (reply, answer) = oneshot::channel();
    sender.send((request.clone(), reply)).unwrap();
    (request, answer)
}

async fn receive_approvals(app: &mut App, count: usize) {
    while app.pop_pending_event().is_some() {}
    for _ in 0..count {
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
            .await
            .unwrap();
        assert!(matches!(event, AppEvent::Status(status) if status.starts_with("approval needed")));
    }
}

#[tokio::test]
async fn concurrent_approvals_queue_and_are_answered_in_order() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let (sender, receiver) = mpsc::unbounded_channel();
    app.approvals.rx = Some(receiver);
    let (first, mut first_answer) = queued_request(&sender, "write", "write a");
    let (second, mut second_answer) = queued_request(&sender, "write", "write b");
    receive_approvals(&mut app, 2).await;
    assert_eq!(app.approvals.pending_request.as_ref(), Some(&first));
    assert_eq!(app.approval_count(), 2);
    app.execute(AppCommand::Approve {
        decision: Decision::Allow,
    })
    .unwrap();
    assert_eq!(first_answer.try_recv().unwrap(), Decision::Allow);
    assert!(second_answer.try_recv().is_err());
    assert_eq!(app.approvals.pending_request.as_ref(), Some(&second));
    assert_eq!(app.approval_count(), 1);
    app.execute(AppCommand::Approve {
        decision: Decision::Deny,
    })
    .unwrap();
    assert_eq!(second_answer.try_recv().unwrap(), Decision::Deny);
    assert!(app.approvals.pending.is_none());
    assert!(app.approvals.pending_request.is_none());
    assert_eq!(app.approval_count(), 0);
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn allow_for_session_answers_waiting_requests_of_the_same_kind_unseen() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let (sender, receiver) = mpsc::unbounded_channel();
    app.approvals.rx = Some(receiver);
    let (_, mut edit_answer) = queued_request(&sender, "edit", "edit a");
    let (delete, mut delete_answer) = queued_request(&sender, "delete", "delete b");
    let (_, mut queued_edit_answer) = queued_request(&sender, "edit", "edit c");
    receive_approvals(&mut app, 3).await;
    let (_, mut unreceived_edit_answer) = queued_request(&sender, "edit", "edit d");
    let shown = app.approvals.shown;
    app.execute(AppCommand::Approve {
        decision: Decision::AllowForSession,
    })
    .unwrap();
    assert_eq!(edit_answer.try_recv().unwrap(), Decision::AllowForSession);
    assert_eq!(queued_edit_answer.try_recv().unwrap(), Decision::Allow);
    assert_eq!(unreceived_edit_answer.try_recv().unwrap(), Decision::Allow);
    assert_eq!(app.approvals.pending_request.as_ref(), Some(&delete));
    assert_eq!(app.approvals.shown, shown + 1);
    assert_eq!(app.approval_count(), 1);
    assert!(delete_answer.try_recv().is_err());
    app.execute(AppCommand::Approve {
        decision: Decision::Deny,
    })
    .unwrap();
    assert_eq!(delete_answer.try_recv().unwrap(), Decision::Deny);
    assert!(app.approvals.pending.is_none());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

fn wave_requests() -> Vec<ApprovalRequest> {
    [
        ("fs", "edit", "edit a\n-old\n+new"),
        ("fs", "write", "write b"),
        ("fs", "move", "move c -> d"),
        ("fs", "delete", "delete e (1 lines)"),
        ("shell", "run", "$ true"),
    ]
    .into_iter()
    .map(|(tool, action, summary)| ApprovalRequest {
        class: None,
        detail: None,
        tool: tool.into(),
        action: action.into(),
        summary: summary.into(),
        allow_session: true,
    })
    .collect()
}

#[tokio::test]
async fn channel_wave_summary_and_decisions_remember_every_requested_kind() {
    for (answer, expected) in [
        (Decision::Allow, WaveDecision::AllowAll),
        (Decision::AllowForSession, WaveDecision::AllowAllForSession),
        (Decision::ReviewEach, WaveDecision::ReviewEach),
        (Decision::Deny, WaveDecision::DenyAll),
    ] {
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let approver = ChannelApprover::new(sender);
        let requests = wave_requests();
        let (decision, ()) = tokio::join!(approver.request_many(requests.clone()), async {
            let (shown, reply) = receiver.recv().await.unwrap();
            assert_eq!(shown.tool, "wave");
            assert_eq!(shown.action, "5 calls");
            assert_eq!(
                shown.summary,
                "2 edits, 1 move, 1 delete, 1 command\n1. fs edit\n  edit a\n  -old\n  +new\n2. fs write\n  write b\n3. fs move\n  move c -> d\n4. fs delete\n  delete e (1 lines)\n5. shell run\n  $ true"
            );
            reply.send(answer).unwrap();
        });
        assert_eq!(decision, expected);
        if answer == Decision::AllowForSession {
            assert_eq!(
                approver.request_many(requests.clone()).await,
                WaveDecision::AllowAll
            );
            for request in requests {
                assert_eq!(approver.request(request).await, Decision::Allow);
            }
            assert!(receiver.try_recv().is_err());
        } else {
            assert!(approver.allowed.lock().unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn channel_wave_drops_granted_kinds_and_uses_a_plain_prompt_for_one_remaining_kind() {
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = ChannelApprover::new(sender);
    let requests = wave_requests();
    let edit = requests[0].clone();
    let delete = requests[3].clone();
    let shell = requests[4].clone();
    let (_, ()) = tokio::join!(approver.request(edit.clone()), async {
        receiver
            .recv()
            .await
            .unwrap()
            .1
            .send(Decision::AllowForSession)
            .unwrap();
    });
    let (decision, ()) = tokio::join!(
        approver.request_many(vec![edit.clone(), delete.clone(), shell]),
        async {
            let (shown, reply) = receiver.recv().await.unwrap();
            assert_eq!(shown.action, "2 calls");
            assert!(
                shown
                    .summary
                    .starts_with("1 delete, 1 command\n1. fs delete\n")
            );
            assert!(!shown.summary.contains("edit a"));
            reply.send(Decision::Deny).unwrap();
        }
    );
    assert_eq!(decision, WaveDecision::DenyAll);
    assert_eq!(
        approver.request_many(vec![edit.clone()]).await,
        WaveDecision::AllowAll
    );
    assert_eq!(
        approver.request_many(vec![edit, delete.clone()]).await,
        WaveDecision::ReviewEach
    );
    assert!(receiver.try_recv().is_err());
    let (decision, ()) = tokio::join!(approver.request(delete.clone()), async {
        let (shown, reply) = receiver.recv().await.unwrap();
        assert_eq!(shown, delete);
        reply.send(Decision::Allow).unwrap();
    });
    assert_eq!(decision, Decision::Allow);
}

#[tokio::test]
async fn remembered_shell_kind_does_not_allow_an_unparseable_command_without_review() {
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = ChannelApprover::new(sender);
    let shell = wave_requests().pop().unwrap();
    let (_, ()) = tokio::join!(approver.request(shell.clone()), async {
        receiver
            .recv()
            .await
            .unwrap()
            .1
            .send(Decision::AllowForSession)
            .unwrap();
    });
    let unparseable = ApprovalRequest {
        summary: "could not parse safely: computed command word\n$ \"$COMMAND\"".into(),
        ..shell
    };
    let (decision, ()) = tokio::join!(approver.request(unparseable.clone()), async {
        let (shown, reply) = receiver.recv().await.unwrap();
        assert_eq!(shown, unparseable);
        reply.send(Decision::Deny).unwrap();
    });
    assert_eq!(decision, Decision::Deny);
}

#[test]
fn remembering_shell_permission_keeps_queued_unparseable_commands_for_individual_review() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let shell = wave_requests().pop().unwrap();
    let (first, mut first_answer) = oneshot::channel();
    let (second, mut second_answer) = oneshot::channel();
    app.approvals.pending = Some(first);
    app.approvals.pending_request = Some(shell.clone());
    let unparseable = ApprovalRequest {
        summary: "could not parse safely: computed command word\n$ \"$COMMAND\"".into(),
        ..shell
    };
    app.approvals.queue.push_back((unparseable.clone(), second));
    app.execute(AppCommand::Approve {
        decision: Decision::AllowForSession,
    })
    .unwrap();
    assert_eq!(first_answer.try_recv().unwrap(), Decision::AllowForSession);
    assert!(second_answer.try_recv().is_err());
    assert_eq!(app.approvals.pending_request.as_ref(), Some(&unparseable));
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn combined_approval_cancels_with_its_caller_and_denies_closed_channels() {
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let approver = Arc::new(ChannelApprover::new(sender));
    let caller = tokio::spawn({
        let approver = approver.clone();
        async move { approver.request_many(wave_requests()).await }
    });
    let (shown, mut reply) = receiver.recv().await.unwrap();
    assert_eq!(shown.tool, "wave");
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    reply.closed().await;
    assert!(reply.is_closed());
    assert!(approver.allowed.lock().unwrap().is_empty());
    drop(receiver);
    assert_eq!(
        approver.request_many(wave_requests()).await,
        WaveDecision::DenyAll
    );
}

#[test]
fn allowing_a_wave_for_the_session_never_allows_an_unrelated_queued_wave_by_count() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let request = ApprovalRequest {
        tool: "wave".into(),
        class: None,
        detail: None,
        action: "2 calls".into(),
        summary: "2 edits".into(),
        allow_session: true,
    };
    let (first, mut first_answer) = oneshot::channel();
    let (second, mut second_answer) = oneshot::channel();
    app.approvals.pending = Some(first);
    app.approvals.pending_request = Some(request.clone());
    app.approvals.queue.push_back((
        ApprovalRequest {
            summary: "2 deletes".into(),
            ..request
        },
        second,
    ));
    app.execute(AppCommand::Approve {
        decision: Decision::AllowForSession,
    })
    .unwrap();
    assert_eq!(first_answer.try_recv().unwrap(), Decision::AllowForSession);
    assert!(second_answer.try_recv().is_err());
    assert_eq!(
        app.approvals.pending_request.as_ref().unwrap().summary,
        "2 deletes"
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn approvals_whose_tool_call_went_away_are_skipped() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let (sender, receiver) = mpsc::unbounded_channel();
    app.approvals.rx = Some(receiver);
    let (_, mut first_answer) = queued_request(&sender, "write", "write a");
    let (_, dropped_answer) = queued_request(&sender, "write", "write b");
    let (third, third_answer) = queued_request(&sender, "write", "write c");
    receive_approvals(&mut app, 3).await;
    drop(dropped_answer);
    assert_eq!(app.approval_count(), 2);
    app.execute(AppCommand::Approve {
        decision: Decision::Allow,
    })
    .unwrap();
    assert_eq!(first_answer.try_recv().unwrap(), Decision::Allow);
    assert_eq!(app.approvals.pending_request.as_ref(), Some(&third));
    assert!(app.approvals.queue.is_empty());
    drop(third_answer);
    let event = tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
        .await
        .unwrap();
    assert!(matches!(event, AppEvent::Status(status) if status == "approval cancelled"));
    assert!(app.approvals.pending.is_none());
    assert!(app.approvals.pending_request.is_none());
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

const BROKEN_UI: &str =
    "```dugix-ui\n{\"version\":1,\"title\":\"Choice\",\"view\":[{\"type\":\"radio\"}]}\n```";
const FIXED_UI: &str = "```dugix-ui\n{\"version\":1,\"title\":\"Choice\",\"view\":[{\"type\":\"text\",\"text\":\"Fixed\"}]}\n```";

async fn ui_repair_app(
    response: &str,
    status: u16,
    incognito: bool,
) -> (
    App,
    tokio::task::JoinHandle<Vec<(String, serde_json::Value)>>,
) {
    let body = serde_json::json!({
        "choices":[{"message":{"content":response}}],
        "usage":{"prompt_tokens":120,"completion_tokens":40,"cost":0.002}
    });
    let (provider, server) = crate::provider::openrouter::decider_mock::server(
        status,
        body.to_string(),
        std::time::Duration::ZERO,
        1,
    )
    .await;
    let mut app = app_with_key();
    app.backends.set(BackendTag::OpenRouter, provider);
    app.interactive_ui = true;
    app.incognito = incognito;
    app.settings.compact_threshold = 0;
    app.current_model = Some("b/two".into());
    let mut session = if incognito {
        crate::db::Session {
            id: uuid::Uuid::new_v4().to_string(),
            title: "private UI".into(),
            model: "a/one".into(),
            slug: None,
            created_at: chrono::Utc::now().to_rfc3339(),
            compact_summary: None,
            compact_through: 0,
            swarm_mode: false,
            kind: "chat".into(),
            research_parent_id: None,
        }
    } else {
        app.db
            .create_session("UI", "a/one", &app.active_space.id, "chat")
            .unwrap()
    };
    session.slug = Some("ui".into());
    insert_chat_task(&mut app, &session.id);
    app.session = Some(session);
    (app, server)
}

fn finish_ui_reply(app: &mut App, content: &str) {
    app.on_chat_event(1, StreamEvent::Token(content.into()))
        .unwrap();
    app.on_chat_event(1, StreamEvent::Done).unwrap();
}

async fn ui_repair_event(app: &mut App) -> AppEvent {
    tokio::time::timeout(std::time::Duration::from_secs(5), app.next_event())
        .await
        .unwrap()
}

#[tokio::test]
async fn ui_repair_replaces_only_the_failing_fence_and_logs_its_usage() {
    let (mut app, server) =
        ui_repair_app(&format!("Here is the fix:\n{FIXED_UI}\nDone."), 200, false).await;
    let root = app.space.root.clone();
    let sid = app.session.as_ref().unwrap().id.clone();
    let original = format!("Before ✦\n{BROKEN_UI}\nAfter.\n{FIXED_UI}");
    finish_ui_reply(&mut app, &original);
    assert_eq!(app.last_status(), "fixing the UI…");
    assert_eq!(app.messages.last().unwrap().content, original);
    assert!(matches!(ui_repair_event(&mut app).await, AppEvent::Status(s) if s == "UI fixed"));
    let expected = format!("Before ✦\n{FIXED_UI}\nAfter.\n{FIXED_UI}");
    assert_eq!(app.messages.last().unwrap().content, expected);
    assert_eq!(
        app.db.load_messages(&sid).unwrap().last().unwrap().content,
        expected
    );
    assert!(matches!(
        app.pop_pending_event(),
        Some(AppEvent::HistoryInvalidated)
    ));
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 1);
    let request = &requests[0].1;
    assert_eq!(request["model"], "a/one");
    assert_eq!(request["stream"], false);
    assert!(request.get("tools").is_none());
    assert_eq!(request["messages"][0]["role"], "system");
    assert!(
        request["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("dugix-ui")
    );
    assert_eq!(request["messages"][1]["content"], format!("{BROKEN_UI}\n"));
    let prompt = request["messages"][2]["content"].as_str().unwrap();
    assert!(prompt.contains("Your dugix-ui block \"Choice\" failed validation:\nview[0]: unknown node type \"radio\""), "{prompt}");
    assert!(prompt.contains("Reply with ONLY the corrected dugix-ui fenced block, nothing else."));
    let usage = app.db.usage_recent(10, None).unwrap();
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[0].model, "a/one");
    assert_eq!(usage[0].prompt_tokens, 120);
    assert_eq!(usage[0].completion_tokens, 40);
    assert_eq!(usage[0].cost, Some(0.002));
    app.on_chat_event(1, StreamEvent::Done).unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(25), app.next_event())
            .await
            .is_err()
    );
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn ui_repair_failure_keeps_the_reply_and_never_retries() {
    for (response, code, error) in [
        (BROKEN_UI, 200, "view[0]: unknown node type"),
        (
            "no fenced block",
            200,
            "expected 1 corrected dugix-ui block",
        ),
        ("bad request", 400, ""),
    ] {
        let (mut app, server) = ui_repair_app(response, code, false).await;
        let root = app.space.root.clone();
        let sid = app.session.as_ref().unwrap().id.clone();
        finish_ui_reply(&mut app, BROKEN_UI);
        assert_eq!(app.last_status(), "fixing the UI…");
        let AppEvent::Status(status) = ui_repair_event(&mut app).await else {
            panic!("expected repair status");
        };
        assert!(status.starts_with("UI repair failed — "), "{status}");
        assert!(status.contains(error), "{status}");
        assert_eq!(app.messages.last().unwrap().content, BROKEN_UI);
        assert_eq!(
            app.db.load_messages(&sid).unwrap().last().unwrap().content,
            BROKEN_UI
        );
        assert!(
            app.build_history()
                .last()
                .unwrap()
                .content
                .contains("failed to render")
        );
        assert!(app.pop_pending_event().is_none());
        assert_eq!(server.await.unwrap().len(), 1);
        app.on_chat_event(1, StreamEvent::Done).unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(25), app.next_event())
                .await
                .is_err()
        );
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn ui_repair_is_skipped_for_valid_disabled_open_or_unviewed_blocks() {
    for (content, enabled, viewing) in [
        (FIXED_UI, true, true),
        (BROKEN_UI, false, true),
        ("```dugix-ui\n{", true, true),
        (BROKEN_UI, true, false),
        ("````markdown\n```dugix-ui\n{\n```\n````", true, true),
    ] {
        let (mut app, server) = ui_repair_app(FIXED_UI, 200, false).await;
        let root = app.space.root.clone();
        app.interactive_ui = enabled;
        if !viewing {
            app.session = None;
        }
        finish_ui_reply(&mut app, content);
        assert!(!app.last_status().contains("fixing"));
        assert!(app.ui_repair.messages.is_empty());
        assert!(app.db.usage_recent(10, None).unwrap().is_empty());
        server.abort();
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn incognito_ui_repair_updates_memory_without_database_writes() {
    let (mut app, server) = ui_repair_app(FIXED_UI, 200, true).await;
    let root = app.space.root.clone();
    let sid = app.session.as_ref().unwrap().id.clone();
    finish_ui_reply(&mut app, BROKEN_UI);
    assert_eq!(app.last_status(), "fixing the UI…");
    assert!(matches!(ui_repair_event(&mut app).await, AppEvent::Status(s) if s == "UI fixed"));
    assert_eq!(app.messages.last().unwrap().content, FIXED_UI);
    assert!(app.db.load_messages(&sid).unwrap().is_empty());
    assert!(app.db.get_session(&sid).unwrap().is_none());
    assert!(app.db.usage_recent(10, None).unwrap().is_empty());
    assert!(matches!(
        app.pop_pending_event(),
        Some(AppEvent::HistoryInvalidated)
    ));
    assert_eq!(server.await.unwrap().len(), 1);
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_new_user_turn_cancels_applying_the_old_ui_repair() {
    for incognito in [false, true] {
        let (mut app, server) = ui_repair_app(FIXED_UI, 200, incognito).await;
        let root = app.space.root.clone();
        let sid = app.session.as_ref().unwrap().id.clone();
        finish_ui_reply(&mut app, BROKEN_UI);
        assert_eq!(app.last_status(), "fixing the UI…");
        assert_eq!(server.await.unwrap().len(), 1);
        app.next_chat_task_id = 2;
        app.send_message("another turn".into()).unwrap();
        app.stop_stream().unwrap();
        while app.pop_pending_event().is_some() {}
        loop {
            if matches!(ui_repair_event(&mut app).await, AppEvent::Status(s) if s.is_empty()) {
                break;
            }
        }
        assert_eq!(app.messages[0].content, BROKEN_UI);
        assert_eq!(app.messages[1].content, "another turn");
        assert!(app.pop_pending_event().is_none());
        let stored = app.db.load_messages(&sid).unwrap();
        if incognito {
            assert!(stored.is_empty());
        } else {
            assert_eq!(stored[0].content, BROKEN_UI);
            assert_eq!(stored[1].content, "another turn");
        }
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn several_failing_ui_blocks_are_repaired_in_one_request() {
    let second = "~~~dugix-ui\n{\"version\":1,\"title\":\"Second\",\"view\":[{\"type\":\"text\",\"text\":42}]}\n~~~";
    let fixed_second = "```dugix-ui\n{\"version\":1,\"title\":\"Second\",\"view\":[{\"type\":\"text\",\"text\":\"Second fix\"}]}\n```";
    let (mut app, server) = ui_repair_app(&format!("{FIXED_UI}\n{fixed_second}"), 200, false).await;
    let root = app.space.root.clone();
    let quoted = BROKEN_UI
        .lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    let quoted_fix = FIXED_UI
        .lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    finish_ui_reply(
        &mut app,
        &format!("Intro\n{quoted}\nBetween\n{FIXED_UI}\n{second}\nEnd"),
    );
    assert_eq!(app.last_status(), "fixing the UI…");
    assert!(matches!(ui_repair_event(&mut app).await, AppEvent::Status(s) if s == "UI fixed"));
    let expected = format!("Intro\n{quoted_fix}\nBetween\n{FIXED_UI}\n{fixed_second}\nEnd");
    assert_eq!(app.messages.last().unwrap().content, expected);
    let sid = &app.session.as_ref().unwrap().id;
    assert_eq!(
        app.db.load_messages(sid).unwrap().last().unwrap().content,
        expected
    );
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 1);
    let prompt = requests[0].1["messages"][2]["content"].as_str().unwrap();
    assert!(prompt.contains("block \"Choice\" failed validation"));
    assert!(prompt.contains("block \"Second\" failed validation"));
    assert!(prompt.contains("view[0].text:"), "{prompt}");
    assert!(prompt.contains("expected a string"), "{prompt}");
    drop(app);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn ui_repair_matches_the_stored_message_id_after_reload_and_rejects_newer_turns() {
    for moved_on in [false, true] {
        let (mut app, server) = ui_repair_app(FIXED_UI, 200, false).await;
        let root = app.space.root.clone();
        let sid = app.session.as_ref().unwrap().id.clone();
        finish_ui_reply(&mut app, BROKEN_UI);
        assert_eq!(app.last_status(), "fixing the UI…");
        if moved_on {
            app.db
                .add_user_message(&sid, "next turn from another caller")
                .unwrap();
        }
        app.switch_to_session_by_id(&sid).unwrap();
        while app.pop_pending_event().is_some() {}
        let AppEvent::Status(status) = ui_repair_event(&mut app).await else {
            panic!("expected repair status");
        };
        let expected = if moved_on { BROKEN_UI } else { FIXED_UI };
        assert_eq!(status, if moved_on { "" } else { "UI fixed" });
        assert_eq!(app.messages[0].content, expected);
        assert_eq!(app.db.load_messages(&sid).unwrap()[0].content, expected);
        assert_eq!(server.await.unwrap().len(), 1);
        drop(app);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn connectors_slash_command_parses_every_form() {
    use crate::app::AppCommand as C;
    let app = app_with_key();
    let root = app.space.root.clone();
    for alias in ["connectors", "connector", "mcp", "integrations"] {
        assert_eq!(app.parse_command(alias), Ok(C::OpenConnectors), "{alias}");
    }
    assert_eq!(
        app.parse_command("connectors add linear https://mcp.linear.app/mcp"),
        Ok(C::AddConnector {
            name: "linear".into(),
            url: Some("https://mcp.linear.app/mcp".into()),
            command: Vec::new(),
            bearer: false,
        })
    );
    assert_eq!(
        app.parse_command("connectors add gh https://api.example.com/mcp --bearer"),
        Ok(C::AddConnector {
            name: "gh".into(),
            url: Some("https://api.example.com/mcp".into()),
            command: Vec::new(),
            bearer: true,
        })
    );
    assert_eq!(
        app.parse_command(r#"connectors add files npx -y srv "/My Notes""#),
        Ok(C::AddConnector {
            name: "files".into(),
            url: None,
            command: vec!["npx".into(), "-y".into(), "srv".into(), "/My Notes".into()],
            bearer: false,
        })
    );
    assert_eq!(
        app.parse_command("connectors remove linear"),
        Ok(C::RemoveConnector {
            name: "linear".into()
        })
    );
    assert_eq!(
        app.parse_command("connectors disable linear"),
        Ok(C::SetConnectorEnabled {
            name: "linear".into(),
            on: false
        })
    );
    assert_eq!(
        app.parse_command("connectors deny linear delete_issue"),
        Ok(C::SetConnectorPolicy {
            name: "linear".into(),
            tool: "delete_issue".into(),
            policy: "deny".into(),
        })
    );
    assert_eq!(
        app.parse_command("connectors import cursor"),
        Ok(C::ImportConnectors {
            source: "cursor".into(),
            names: Vec::new()
        })
    );
    for bad in [
        "connectors add",
        "connectors add onlyname",
        "connectors allow linear",
        "connectors frobnicate x",
        "connectors add f \"unterminated",
    ] {
        assert!(app.parse_command(bad).is_err(), "{bad}");
    }
    assert!(COMMANDS.iter().any(|command| command.name == "connectors"));
    for command in [
        C::OpenConnectors,
        C::SetConnectorPolicy {
            name: "a".into(),
            tool: "b".into(),
            policy: "ask".into(),
        },
    ] {
        let json = serde_json::to_string(&command).unwrap();
        assert_eq!(serde_json::from_str::<C>(&json).unwrap(), command);
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn connector_commands_run_through_the_seam_and_local_commands_need_the_terminal_ui() {
    use crate::app::AppCommand as C;
    let mut app = app_with_key();
    let root = app.space.root.clone();
    app.execute(C::AddConnector {
        name: "linear".into(),
        url: Some("https://mcp.linear.app/mcp".into()),
        command: Vec::new(),
        bearer: false,
    })
    .unwrap();
    assert_eq!(app.connectors.infos().len(), 1);
    let local = C::AddConnector {
        name: "files".into(),
        url: None,
        command: vec!["npx".into(), "srv".into()],
        bearer: false,
    };
    let error = app.execute(local.clone()).unwrap_err().to_string();
    assert!(error.contains("terminal UI"), "{error}");
    assert_eq!(app.connectors.infos().len(), 1);
    app.interactive_ui = true;
    app.execute(local).unwrap();
    assert_eq!(app.connectors.infos().len(), 2);

    app.execute(C::SetConnectorEnabled {
        name: "files".into(),
        on: false,
    })
    .unwrap();
    assert!(!app.connectors.config_of("files").unwrap().enabled);
    app.execute(C::SetConnectorPolicy {
        name: "linear".into(),
        tool: "t".into(),
        policy: "deny".into(),
    })
    .unwrap();
    assert_eq!(
        app.connectors.config_of("linear").unwrap().policy("t"),
        Some(crate::connectors::Policy::Deny)
    );
    app.execute(C::SetConnectorPolicy {
        name: "linear".into(),
        tool: "t".into(),
        policy: "default".into(),
    })
    .unwrap();
    assert_eq!(
        app.connectors.config_of("linear").unwrap().policy("t"),
        None
    );
    assert!(
        app.execute(C::SetConnectorPolicy {
            name: "linear".into(),
            tool: "t".into(),
            policy: "sometimes".into()
        })
        .is_err()
    );
    app.execute(C::RemoveConnector {
        name: "files".into(),
    })
    .unwrap();
    assert!(
        app.execute(C::RemoveConnector {
            name: "files".into()
        })
        .is_err()
    );
    assert_eq!(app.connectors.infos().len(), 1);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn connector_import_reads_only_the_injected_paths_and_skips_commands_off_the_tui() {
    use crate::app::AppCommand as C;
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let desktop = root.join("claude_desktop_config.json");
    std::fs::write(
        &desktop,
        r#"{"mcpServers": {"linear": {"url": "https://mcp.linear.app/mcp"}, "files": {"command": "npx", "args": ["srv"]}}}"#,
    )
    .unwrap();
    app.import_paths = Some(crate::connectors::import::ImportPaths {
        claude_desktop: Some(desktop),
        ..Default::default()
    });
    app.execute(C::ImportConnectors {
        source: "claude-desktop".into(),
        names: Vec::new(),
    })
    .unwrap();
    let names: Vec<_> = app
        .connectors
        .infos()
        .into_iter()
        .map(|info| info.name)
        .collect();
    assert_eq!(
        names,
        ["linear"],
        "the command server needs the terminal UI"
    );
    app.interactive_ui = true;
    app.execute(C::ImportConnectors {
        source: "all".into(),
        names: Vec::new(),
    })
    .unwrap();
    assert_eq!(app.connectors.infos().len(), 2);
    assert!(
        app.execute(C::ImportConnectors {
            source: "notion".into(),
            names: Vec::new()
        })
        .is_err()
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn connector_approvals_keep_grants_in_the_registry_not_in_the_approver() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    let (sender, receiver) = mpsc::unbounded_channel();
    app.approvals.rx = Some(receiver);
    let approver = Arc::new(ChannelApprover::new(sender));
    let ask_with = |class: Option<&'static str>| {
        let approver = Arc::clone(&approver);
        tokio::spawn(async move {
            approver
                .request(ApprovalRequest {
                    tool: "linear".into(),
                    class: class.map(str::to_string),
                    detail: None,
                    action: "create_issue".into(),
                    summary: "writes".into(),
                    allow_session: true,
                })
                .await
        })
    };
    for round in 0..2 {
        let ask = ask_with(Some("connector"));
        receive_approvals(&mut app, 1).await;
        assert!(
            app.approvals.pending_request.is_some(),
            "round {round} prompted"
        );
        app.answer_approval(Decision::AllowForSession);
        assert_eq!(ask.await.unwrap(), Decision::AllowForSession);
    }
    let ask = ask_with(Some("connector"));
    receive_approvals(&mut app, 1).await;
    app.answer_approval(Decision::AllowAlways);
    assert_eq!(ask.await.unwrap(), Decision::AllowAlways);
    let ask = ask_with(None);
    receive_approvals(&mut app, 1).await;
    app.answer_approval(Decision::AllowAlways);
    assert_eq!(ask.await.unwrap(), Decision::Allow);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_new_conversation_forgets_connector_session_grants() {
    use crate::connectors::protocol::{Annotations, ToolInfo};
    use crate::connectors::{Access, ConnectorConfig, Status};
    let mut app = app_with_key();
    let root = app.space.root.clone();
    app.connectors
        .add("demo", ConnectorConfig::remote("https://demo.example/mcp"))
        .unwrap();
    app.connectors.force_state(
        "demo",
        Status::Connected { tools: 1 },
        vec![ToolInfo {
            name: "write".into(),
            title: None,
            description: "writes".into(),
            input_schema: serde_json::json!({"type": "object"}),
            annotations: Annotations::default(),
        }],
    );
    let target = app.connectors.resolve("demo__write").unwrap();
    app.connectors.grant_session(&target);
    app.connectors.promote(&target);
    assert_eq!(app.connectors.access(&target), Access::Free);
    app.new_session();
    assert_eq!(
        app.connectors.access(&target),
        Access::Ask { changed: false }
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn toolboxes_get_the_connector_registry_but_evals_do_not() {
    let mut app = app_with_key();
    let root = app.space.root.clone();
    assert!(app.toolbox.defs().iter().all(|d| !d.name.contains("__")));
    app.refresh_toolbox();
    let before = serde_json::to_string(&app.toolbox.defs()).unwrap();
    app.connectors
        .add(
            "demo",
            crate::connectors::ConnectorConfig::remote("https://demo.example/mcp"),
        )
        .unwrap();
    assert_eq!(serde_json::to_string(&app.toolbox.defs()).unwrap(), before);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn chat_toolbox_connector_writes_reach_the_existing_app_approval_channel() {
    use crate::connectors::protocol::{Annotations, ToolInfo};
    use crate::connectors::{ConnectorConfig, Env, Registry, Status, Tuning};
    let mut app = app_with_key();
    let root = app.space.root.clone();
    app.connectors = Registry::new(Env {
        config_path: None,
        logs_dir: None,
        vault: Arc::new(crate::connectors::secrets::Vault::in_memory()),
        notes: None,
        tuning: Tuning::default(),
        autostart: false,
    });
    app.connectors
        .add(
            "chat-fixture",
            ConnectorConfig::remote("https://fixture.example/mcp"),
        )
        .unwrap();
    app.connectors.force_state(
        "chat-fixture",
        Status::Connected { tools: 1 },
        vec![ToolInfo {
            name: "write".into(),
            title: None,
            description: "Write a note".into(),
            input_schema: serde_json::json!({"type": "object"}),
            annotations: Annotations::default(),
        }],
    );
    assert!(!app.work_mode.is_agent());
    app.interactive_approvals = true;
    app.refresh_toolbox();
    let tools = Arc::clone(&app.toolbox);
    let call = tokio::spawn(async move {
        tools
            .run("chat-fixture__write", r#"{"text":"a note"}"#)
            .await
    });
    receive_approvals(&mut app, 1).await;
    let request = app.approvals.pending_request.as_ref().unwrap();
    assert_eq!(request.class.as_deref(), Some("connector"));
    assert_eq!(request.tool, "chat-fixture");
    assert!(request.summary.contains("a note"));
    app.answer_approval(Decision::Deny);
    assert!(call.await.unwrap().0.starts_with("denied by the user"));
    std::fs::remove_dir_all(root).unwrap();
}

fn catalog_model(backend: BackendTag, id: &str) -> Model {
    Model {
        id: id.into(),
        name: id.into(),
        reasoning_efforts: Vec::new(),
        context_length: None,
        supports_images: false,
        supports_image_generation: false,
        supports_video_generation: false,
        backend,
        pricing: None,
        aliases: Vec::new(),
    }
}

fn app_on(provider: OpenRouter, chat_model: &str) -> App {
    let mut a = App::new(Db::open_in_memory().unwrap(), None, test_space());
    a.backends = Backends::default();
    a.backends.set(provider.backend_tag(), provider);
    a.current_model = Some(chat_model.to_string());
    a
}

#[test]
fn background_jobs_use_the_session_model() {
    for (provider, chat, expected) in [
        (
            OpenRouter::openrouter_flavor("k".into()),
            "a/chat",
            "a/chat",
        ),
        (OpenRouter::openai("k".into()), "openai:gpt-5", "gpt-5"),
        (
            OpenRouter::openai_codex("k".into()),
            "codex:gpt-5.5",
            "gpt-5.5",
        ),
        (
            OpenRouter::opencode_go("k".into()),
            "opencode:kimi-k2.7-code",
            "kimi-k2.7-code",
        ),
        (
            OpenRouter::local("http://127.0.0.1:9/v1").unwrap(),
            "local:big",
            "big",
        ),
        (
            OpenRouter::mistral("k".into()),
            "mistral:mistral-vibe-cli-latest",
            "mistral-vibe-cli-latest",
        ),
    ] {
        let tag = provider.backend_tag();
        let mut a = app_on(provider, chat);
        let (provider, model) = a.session_backend().unwrap();
        assert_eq!(provider.backend_tag(), tag);
        assert_eq!(model, expected);
        a.current_model = None;
        assert!(a.session_backend().is_none());
    }
}

#[test]
fn removed_model_settings_are_ignored_on_read_and_rejected_on_set() {
    let removed = [
        ("memory_model", "x/mem"),
        ("transcriber_model", "x/vision"),
        ("ocr_model", "x/ocr"),
        ("ocr_engine", "auto"),
        ("local_ocr_model", "glm-ocr"),
        ("ocr_images", "true"),
        ("embedding_model", ""),
        ("image_gen_model", "x/img"),
        ("video_gen_model", "x/vid"),
    ];
    let mut a = app_with_key();
    let embedding_before = a.index.embedding_model.clone();
    for (key, value) in removed {
        a.db.set_setting(key, value).unwrap();
    }
    a.load_settings();
    assert_eq!(a.index.embedding_model, embedding_before);
    let stored = a.db.load_settings().unwrap();
    for (key, value) in removed {
        assert!(
            stored.iter().any(|(k, v)| k == key && v == value),
            "{key} must be left alone for other devices' sync data"
        );
    }

    for (key, _) in removed {
        let error = a.set_setting(key, "new").unwrap_err().to_string();
        assert_eq!(error, format!("unknown setting: {key}"));
    }
    assert_eq!(a.db.setting("ocr_model").as_deref(), Some("x/ocr"));
    assert_eq!(a.db.setting("ocr_images").as_deref(), Some("true"));
    assert_eq!(
        a.set_setting("ocr_images", "false")
            .unwrap_err()
            .to_string(),
        "unknown setting: ocr_images"
    );
    assert!(
        !a.set_setting("nonsense", "1")
            .unwrap_err()
            .to_string()
            .contains("removed")
    );
}

#[test]
fn the_settings_popup_has_no_model_rows() {
    let model_rows: Vec<_> = SETTINGS_GROUPS
        .iter()
        .flat_map(|group| group.fields)
        .filter(|field| {
            field
                .label()
                .split(" (")
                .next()
                .unwrap_or("")
                .ends_with("model")
        })
        .collect();
    assert!(model_rows.is_empty());
    assert_eq!(
        SettingsField::ALL
            .iter()
            .filter(|field| field
                .label()
                .split(" (")
                .next()
                .unwrap_or("")
                .ends_with("model"))
            .count(),
        0
    );
    for field in SettingsField::ALL {
        assert!(
            SETTINGS_GROUPS.iter().any(|g| g.fields.contains(&field)),
            "{}",
            field.label()
        );
    }
}

#[test]
fn generation_follows_the_active_backends_default_model() {
    let image = OpenRouter::default_image_gen_model;
    let video = OpenRouter::default_video_gen_model;
    let pair = |a: &App, f: fn(&OpenRouter) -> &'static str| {
        a.generation_backend(f)
            .map(|(provider, model)| (provider.backend_tag(), model))
    };

    let a = app_on(OpenRouter::openrouter_flavor("k".into()), "a/chat");
    assert_eq!(
        pair(&a, image),
        Some((BackendTag::OpenRouter, "openai/gpt-image-2".into()))
    );
    assert_eq!(
        pair(&a, video),
        Some((BackendTag::OpenRouter, "google/veo-3.1".into()))
    );

    let a = app_on(OpenRouter::openai("k".into()), "openai:gpt-5");
    assert_eq!(
        pair(&a, image),
        Some((BackendTag::OpenAi, "dall-e-3".into()))
    );
    assert_eq!(pair(&a, video), None);

    for (provider, chat) in [
        (OpenRouter::openai_codex("k".into()), "codex:gpt-5.5"),
        (
            OpenRouter::opencode_go("k".into()),
            "opencode:kimi-k2.7-code",
        ),
        (
            OpenRouter::local("http://127.0.0.1:9/v1").unwrap(),
            "local:m",
        ),
    ] {
        let a = app_on(provider, chat);
        assert_eq!(pair(&a, image), None, "{chat}");
        assert_eq!(pair(&a, video), None, "{chat}");
    }

    let mut a = app_on(OpenRouter::openrouter_flavor("k".into()), "a/chat");
    a.backends
        .set(BackendTag::Codex, OpenRouter::openai_codex("k".into()));
    a.current_model = Some("codex:gpt-5.5".into());
    assert_eq!(pair(&a, image), None);
}

#[test]
fn the_media_tool_exists_only_where_the_active_backend_can_generate() {
    let media_actions = |a: &App| {
        a.toolbox
            .defs()
            .into_iter()
            .find(|tool| tool.name == "media")
            .map(|tool| tool.parameters.to_string())
    };
    let mut a = app_on(OpenRouter::openrouter_flavor("k".into()), "a/chat");
    a.refresh_toolbox();
    let actions = media_actions(&a).expect("OpenRouter generates media");
    assert!(actions.contains("generate_image") && actions.contains("generate_video"));

    a.backends
        .set(BackendTag::Codex, OpenRouter::openai_codex("k".into()));
    a.models = vec![catalog_model(BackendTag::Codex, "gpt-5.5")];
    a.pick_model("codex:gpt-5.5").unwrap();
    assert!(
        media_actions(&a).is_none(),
        "picking a Codex session model rebuilds the toolbox without media"
    );
    a.pick_model("a/chat").unwrap();
    assert!(media_actions(&a).is_some());
}

#[tokio::test]
async fn tools_started_shows_calls_until_each_result_lands() {
    let mut a = app_with_key();
    let task = tokio::spawn(async {});
    let abort = task.abort_handle();
    let _ = task.await;
    a.chat_tasks.insert(
        1,
        ChatTask {
            id: 1,
            session_id: String::new(),
            session_title: String::new(),
            space_id: String::new(),
            model: "a/one".into(),
            model_id: "a/one".into(),
            backend: BackendTag::OpenRouter,
            incognito: true,
            buffer: String::new(),
            thinking: String::new(),
            tool_status: None,
            running_tools: Vec::new(),
            usage: None,
            usage_row_id: None,
            started: std::time::Instant::now(),
            thinking_idx: 0,
            spinner_color: SpinnerColor::Green,
            abort,
        },
    );
    let calls = vec![
        (
            "fetch_url".to_string(),
            r#"{"url":"https://a.test"}"#.to_string(),
        ),
        (
            "fetch_url".to_string(),
            r#"{"url":"https://b.test"}"#.to_string(),
        ),
    ];
    a.on_chat_event(1, StreamEvent::ToolsStarted(calls.clone()))
        .unwrap();
    assert_eq!(a.chat_tasks[&1].running_tools, calls);

    a.on_chat_event(
        1,
        StreamEvent::ToolCall {
            id: "c1".into(),
            reasoning: None,
            assistant_content: None,
            step_start: true,
            name: calls[0].0.clone(),
            arguments: calls[0].1.clone(),
            result: "ok".into(),
        },
    )
    .unwrap();
    assert_eq!(
        a.chat_tasks[&1].running_tools,
        &calls[1..],
        "only the finished call leaves"
    );
}

#[test]
fn running_tool_label_drops_the_missing_result() {
    let label = super::running_tool_label("fetch_url", r#"{"url":"https://a.test"}"#);
    assert!(label.contains("a.test"), "{label}");
    assert!(!label.ends_with('→'), "{label}");
    assert!(super::running_tool_label("mystery", "{}").starts_with("mystery"));
}
