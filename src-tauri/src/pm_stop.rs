use crate::hc_client::{
    hc_keys_core, hc_terminals_core, is_workbench_shell_terminal, qualify_hc_terminal,
    strip_hc_prefix, write_atomic_json,
};
use crate::host_core::HostCore;
use crate::pmlib_bridge::quick::{find_live_quick_terminal_for_machine, is_safe_quick_id};
use crate::types::{HcListPayload, HcTerminal};
use crate::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StopScope {
    #[default]
    Pm,
    Quick,
    Thread,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopRequest {
    #[serde(default)]
    pub scope: StopScope,
    #[serde(default)]
    pub project: String,
    #[serde(default, alias = "sessionId", alias = "id")]
    pub quick_id: Option<String>,
    #[serde(default, alias = "taskId")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default, alias = "targetTerminal")]
    pub terminal: Option<String>,
    #[serde(default)]
    pub created_ms: Option<u64>,
    #[serde(default)]
    pub turn: Option<u64>,
    #[serde(default)]
    pub turn_seq: Option<u64>,
    pub request_id: String,
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    address: String,
    created_ms: u64,
    turn: Option<u64>,
    status_ms: Option<u64>,
    turn_seq: Option<u64>,
    request_id: String,
    // None records an observed ledger turn whose Escape has not been delivered.
    sent_ms: Option<u64>,
}

impl Receipt {
    fn matches(&self, term: &HcTerminal, request: &StopRequest, received_ms: u64) -> bool {
        let Some(sent_ms) = self.sent_ms else {
            return false;
        };
        if self.request_id == request.request_id {
            return true;
        }
        if self.turn != term.turn || request.turn.is_some_and(|turn| Some(turn) != term.turn) {
            return false;
        }
        if let (Some(previous), Some(current)) = (self.turn_seq, request.turn_seq) {
            return previous == current;
        }
        // hc increments this counter when the agent leaves "working", including turn zero.
        if term.turn.is_some() && term.status.as_ref().is_some_and(|s| s.state == "working") {
            return true;
        }
        if self.status_ms.is_some() && self.status_ms == term.status_ms {
            return true;
        }
        // Peers without a turn counter still coalesce overlapping requests and double clicks.
        received_ms.saturating_sub(sent_ms) < 2_000
    }
}

// Match pmlib.home.project_slug for the directory-name labels used by older PMs.
fn directory_slug(name: &str) -> String {
    let slug = name
        .to_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, '_' | '-'))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "project".into()
    } else {
        trimmed[..trimmed.len().min(28)].into()
    }
}

enum LockKey {
    Pm { machine: String, label: String },
    ScopedTerminal { scope: &'static str, address: String },
}

// Both the desktop RPC and a separately running daemon can own the same hc host.
// Keep the ledger sequence and delivery receipt under the same OS lock in both processes.
fn lock_receipt(dir: PathBuf, key_spec: LockKey) -> io::Result<(File, PathBuf)> {
    std::fs::create_dir_all(&dir)?;
    let (prefix, digest) = match key_spec {
        LockKey::Pm { machine, label } => (
            "pm-stop",
            Sha256::digest(serde_json::to_vec(&(machine, label))?),
        ),
        LockKey::ScopedTerminal { scope, address } => (
            match scope {
                "quick" => "quick-stop",
                "thread" => "thread-stop",
                _ => "session-stop",
            },
            Sha256::digest(serde_json::to_vec(&(scope, address))?),
        ),
    };
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(format!("{prefix}-{digest:x}.lock")))?;
    file.lock()?;
    Ok((file, dir.join(format!("{prefix}-{digest:x}.json"))))
}

fn check_machine_online(
    list: &HcListPayload,
    machine: &str,
    label: &str,
) -> Result<(), String> {
    if !machine.is_empty()
        && list
            .machines
            .iter()
            .any(|m| m.name == machine && m.state != "connected")
    {
        return Err(format!("{label} host is offline"));
    }
    Ok(())
}

fn resolve_pm<'a>(
    list: &'a HcListPayload,
    req: &StopRequest,
    machine: &str,
) -> Result<&'a HcTerminal, String> {
    check_machine_online(list, machine, "PM")?;
    let expected_term = req
        .terminal
        .as_deref()
        .map(strip_hc_prefix)
        .filter(|s| !s.is_empty());
    let mut candidates = list.terminals.iter().filter(|term| {
        let owner = term.address.split_once('/').map_or("", |(m, _)| m);
        owner == machine
            && term.state == "live"
            && term.labels.get("pm").is_some_and(|label| {
                label == &req.project
                    || (!label.is_empty()
                        && expected_term == Some(term.address.as_str())
                        && req.created_ms == Some(term.created_ms)
                        && (directory_slug(label) == req.project
                            || directory_slug(&req.project) == *label))
            })
            && !term.labels.contains_key("pm.retired")
    });
    let term = candidates
        .next()
        .ok_or("Project PM is missing or offline")?;
    if candidates.next().is_some() {
        return Err("Multiple live PM terminals for this project".into());
    }
    if expected_term.is_some_and(|expected| expected != term.address)
        || req.created_ms.is_some_and(|ms| ms != term.created_ms)
    {
        return Err("PM session or turn has changed".into());
    }
    Ok(term)
}

fn resolve_quick<'a>(
    list: &'a HcListPayload,
    req: &StopRequest,
    machine: &str,
) -> Result<&'a HcTerminal, String> {
    let clean_machine = (!machine.is_empty()).then_some(machine);
    let qid = req
        .quick_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(q) = qid {
        if !is_safe_quick_id(q) {
            return Err("Invalid quick session ID".into());
        }
    }

    let raw_term = req
        .terminal
        .as_deref()
        .map(strip_hc_prefix)
        .filter(|s| !s.is_empty());
    if qid.is_none() && raw_term.is_none() {
        return Err("Quick stop requires quickId or targetTerminal".into());
    }

    let qualified_term = raw_term.map(|t| qualify_hc_terminal(clean_machine, t));
    let target_machine = qualified_term
        .as_deref()
        .and_then(|addr| addr.split_once('/').map(|(m, _)| m))
        .unwrap_or(machine);
    check_machine_online(list, target_machine, "Quick")?;

    let term = if let Some(ref addr) = qualified_term {
        let hit = list
            .terminals
            .iter()
            .find(|t| t.state == "live" && t.address == *addr)
            .ok_or("Quick terminal is missing or offline")?;
        if hit.labels.contains_key("pm") || is_workbench_shell_terminal(hit) {
            return Err("Refusing to stop non-quick terminal via quick stop".into());
        }
        if let Some(q) = qid {
            let expected_name = format!("quick-{q}");
            let label_quick = hit.labels.get("quick").map(String::as_str);
            let label_task = hit
                .labels
                .get("task")
                .map(String::as_str)
                .filter(|s| !s.is_empty());
            if label_task.is_some() {
                return Err("Target terminal belongs to a task, not a quick session".into());
            }
            if let Some(actual_q) = label_quick {
                if actual_q != q {
                    return Err("Target terminal belongs to a different quick session".into());
                }
            } else if hit.name.as_deref() != Some(expected_name.as_str())
                && hit.labels.get("dudu.role").map(String::as_str) != Some("quick")
            {
                return Err("Target terminal does not match requested quick session".into());
            }
        }
        hit
    } else {
        let q = qid.unwrap();
        find_live_quick_terminal_for_machine(&list.terminals, q, clean_machine, None)
            .ok_or("Quick terminal is missing or offline")?
    };

    if req.created_ms.is_some_and(|ms| ms != term.created_ms) {
        return Err("Quick session or turn has changed".into());
    }
    Ok(term)
}

fn resolve_thread<'a>(
    list: &'a HcListPayload,
    req: &StopRequest,
    machine: &str,
) -> Result<&'a HcTerminal, String> {
    let clean_machine = (!machine.is_empty()).then_some(machine);
    let raw_term = req
        .terminal
        .as_deref()
        .map(strip_hc_prefix)
        .filter(|s| !s.is_empty())
        .ok_or("Thread stop requires an explicit targetTerminal")?;
    let qualified = qualify_hc_terminal(clean_machine, raw_term);
    if qualified.is_empty() {
        return Err("Thread stop requires a valid targetTerminal".into());
    }
    let target_machine = qualified
        .split_once('/')
        .map_or(machine, |(m, _)| m);
    check_machine_online(list, target_machine, "Thread")?;

    let term = list
        .terminals
        .iter()
        .find(|t| t.state == "live" && t.address == qualified)
        .ok_or("Target thread terminal is missing or offline")?;

    if term.labels.contains_key("pm") {
        return Err("Refusing to stop a PM terminal via thread stop".into());
    }
    if is_workbench_shell_terminal(term) {
        return Err("Refusing to stop a workbench shell via thread stop".into());
    }
    if term.labels.contains_key("quick")
        || term.labels.get("dudu.role").map(String::as_str) == Some("quick")
    {
        return Err("Refusing to stop a quick terminal via thread stop".into());
    }
    if let Some(expected_tid) = req
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(actual_tid) = term
            .labels
            .get("task")
            .map(String::as_str)
            .filter(|s| !s.is_empty())
        {
            if actual_tid != expected_tid {
                return Err("Target terminal belongs to a different thread".into());
            }
        }
    }
    if req.created_ms.is_some_and(|ms| ms != term.created_ms) {
        return Err("Thread terminal session has changed".into());
    }
    Ok(term)
}

fn resolve<'a>(
    list: &'a HcListPayload,
    req: &StopRequest,
    machine: &str,
) -> Result<&'a HcTerminal, String> {
    match req.scope {
        StopScope::Pm => resolve_pm(list, req, machine),
        StopScope::Quick => resolve_quick(list, req, machine),
        StopScope::Thread => resolve_thread(list, req, machine),
    }
}

fn scope_display_name(req: &StopRequest) -> &'static str {
    match req.scope {
        StopScope::Pm => "PM",
        StopScope::Quick => "Quick",
        StopScope::Thread => match req
            .role
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "reviewer" => "Reviewer",
            "helper" => "Helper",
            _ => "Thread",
        },
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub async fn stop(core: &HostCore, request: StopRequest) -> Result<(), String> {
    let machine = request.machine.as_deref().map(str::trim).unwrap_or("");
    if request.request_id.trim().is_empty() || machine.contains('/') {
        return Err("Invalid stop request".into());
    }
    if request.scope == StopScope::Pm && request.project.trim().is_empty() {
        return Err("Invalid PM stop request".into());
    }
    let label_name = scope_display_name(&request);
    let received_ms = now_ms();
    let dir = core.get_env().await.ledger_home.join("locks");

    let snapshot = hc_terminals_core(core, Some(false)).await?;
    let selected = resolve(&snapshot, &request, machine)?;
    let selected_address = selected.address.clone();
    let selected_created_ms = selected.created_ms;
    let selected_pm_label = selected.labels.get("pm").cloned();

    let lock_key = match request.scope {
        StopScope::Pm => LockKey::Pm {
            machine: machine.to_owned(),
            label: selected_pm_label.clone().unwrap_or_default(),
        },
        StopScope::Quick => LockKey::ScopedTerminal {
            scope: "quick",
            address: selected_address.clone(),
        },
        StopScope::Thread => LockKey::ScopedTerminal {
            scope: "thread",
            address: selected_address.clone(),
        },
    };

    let (_lock, receipt_path) =
        tokio::task::spawn_blocking(move || lock_receipt(dir, lock_key))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("Could not lock {label_name} stop: {e}"))?;

    let list = hc_terminals_core(core, Some(false)).await?;
    let term = resolve(&list, &request, machine)?;
    if term.address != selected_address
        || term.created_ms != selected_created_ms
        || (request.scope == StopScope::Pm && term.labels.get("pm") != selected_pm_label.as_ref())
    {
        return Err(format!("{label_name} session changed while waiting to stop"));
    }

    let state = term.status.as_ref().map(|s| s.state.as_str()).unwrap_or("");
    if matches!(state, "offline" | "exited") {
        return Err(format!("{label_name} is offline"));
    }
    let inactive = matches!(state, "idle" | "done" | "blocked" | "error");
    let mut previous = match std::fs::read(&receipt_path) {
        Ok(bytes) => {
            let last: Receipt = serde_json::from_slice(&bytes)
                .map_err(|e| format!("Invalid {label_name} stop receipt: {e}"))?;
            (last.address == term.address && last.created_ms == term.created_ms).then_some(last)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Could not read {label_name} stop receipt: {e}")),
    };
    let last_seq = previous.as_ref().and_then(|last| last.turn_seq);
    if matches!((request.turn_seq, last_seq), (Some(current), Some(last)) if current < last) {
        return Ok(());
    }
    if let Some(last) = previous.as_mut() {
        if last.matches(term, &request, received_ms) {
            // A second client may know the ledger sequence for an unnumbered delivery.
            if last.turn_seq.is_none() && request.turn_seq.is_some() {
                last.turn_seq = request.turn_seq;
                write_atomic_json(&receipt_path, last)?;
            }
            return Ok(());
        }
    }
    if request.turn.is_some() && request.turn != term.turn {
        return if inactive {
            Ok(())
        } else {
            Err(format!("{label_name} turn has changed"))
        };
    }
    let mut receipt = Receipt {
        address: term.address.clone(),
        created_ms: term.created_ms,
        turn: term.turn,
        status_ms: term.status_ms,
        request_id: request.request_id,
        turn_seq: request.turn_seq.or(last_seq),
        sent_ms: None,
    };
    // A failed send stays retryable on this turn, but late clients cannot stop an older one.
    if request.turn_seq > last_seq {
        write_atomic_json(&receipt_path, &receipt)?;
    }
    if inactive {
        return Ok(());
    }
    let result = hc_keys_core(core, term.address.clone(), vec!["esc".into()]).await?;
    if result.code != 0 {
        return Err(format!(
            "Could not send Escape to {label_name} ({}): {}",
            result.code,
            result.stderr.trim()
        ));
    }
    receipt.sent_ms = Some(now_ms());
    write_atomic_json(&receipt_path, &receipt)
        .map_err(|e| format!("Escape sent, could not save {label_name} stop receipt: {e}"))
}

#[tauri::command]
pub async fn pm_stop_turn(request: StopRequest, state: State<'_, AppState>) -> Result<(), String> {
    stop(&state.core, request).await
}

#[tauri::command]
pub async fn quick_stop_turn(
    mut request: StopRequest,
    state: State<'_, AppState>,
) -> Result<(), String> {
    request.scope = StopScope::Quick;
    stop(&state.core, request).await
}

#[tauri::command]
pub async fn thread_stop_turn(
    mut request: StopRequest,
    state: State<'_, AppState>,
) -> Result<(), String> {
    request.scope = StopScope::Thread;
    stop(&state.core, request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::ResolvedEnv;
    use serde_json::json;

    fn request() -> StopRequest {
        serde_json::from_value(
            json!({"project":"project-a","machine":"remote-a","requestId":"one"}),
        )
        .unwrap()
    }

    #[test]
    fn selects_unique_live_pm_in_the_requested_namespace() {
        let mut list: HcListPayload = serde_json::from_value(json!({"terminals":[
            {"address":"t1","state":"live","labels":{"pm":"project-a"}},
            {"address":"remote-a/t2","state":"live","labels":{"task":"project-a"}},
            {"address":"remote-a/t3","state":"finished","labels":{"pm":"project-a"}},
            {"address":"remote-a/t4","state":"live","turn":4,"labels":{"pm":"project-a"}}
        ]}))
        .unwrap();
        let mut req = request();
        assert_eq!(
            resolve(&list, &req, "remote-a").unwrap().address,
            "remote-a/t4"
        );
        assert!(resolve(&list, &req, "remote-b").is_err());
        req.created_ms = Some(3);
        assert!(resolve(&list, &req, "remote-a").is_err());
        req.created_ms = None;
        req.terminal = Some("remote-a/t2".into());
        assert!(resolve(&list, &req, "remote-a").is_err());
        req.terminal = None;
        list.terminals.push(list.terminals.last().unwrap().clone());
        assert!(resolve(&list, &req, "remote-a")
            .unwrap_err()
            .contains("Multiple"));
    }

    #[test]
    fn thread_stop_requires_explicit_target_terminal_and_never_kills_worker_when_reviewer_selected() {
        let list: HcListPayload = serde_json::from_value(json!({"terminals":[
            {"address":"t-pm","state":"live","created_ms":10,"labels":{"pm":"proj-a"}},
            {"address":"t-wrk","state":"live","created_ms":20,"labels":{"task":"task-42"}},
            {"address":"t-rev","state":"live","created_ms":30,"labels":{"task":"task-42","dudu.role":"reviewer"}},
            {"address":"t-hlp","state":"live","created_ms":40,"labels":{"helper":"h-1"}},
            {"address":"t-sh","state":"live","created_ms":50,"labels":{"dudu_workbench_shell":"1","dudu_project":"proj-a"}},
            {"address":"t-qk","state":"live","created_ms":60,"labels":{"quick":"q-20260101-abcd","dudu.role":"quick"}}
        ]}))
        .unwrap();

        // Missing targetTerminal MUST be rejected (never guess main worker!)
        let missing_req: StopRequest = serde_json::from_value(json!({
            "scope": "thread",
            "threadId": "task-42",
            "requestId": "req-1"
        }))
        .unwrap();
        assert!(resolve(&list, &missing_req, "").unwrap_err().contains("targetTerminal"));

        // Selecting Reviewer resolves strictly to t-rev, NOT t-wrk
        let rev_req: StopRequest = serde_json::from_value(json!({
            "scope": "thread",
            "threadId": "task-42",
            "role": "reviewer",
            "targetTerminal": "hc:t-rev",
            "createdMs": 30,
            "requestId": "req-2"
        }))
        .unwrap();
        assert_eq!(resolve(&list, &rev_req, "").unwrap().address, "t-rev");

        // Selecting Helper without task label resolves strictly to t-hlp
        let hlp_req: StopRequest = serde_json::from_value(json!({
            "scope": "thread",
            "threadId": "task-42",
            "role": "helper",
            "targetTerminal": "t-hlp",
            "requestId": "req-3"
        }))
        .unwrap();
        assert_eq!(resolve(&list, &hlp_req, "").unwrap().address, "t-hlp");

        // Refuses PM, workbench shell, quick terminal, and wrong task
        for bad_target in ["t-pm", "t-sh", "t-qk"] {
            let bad_req: StopRequest = serde_json::from_value(json!({
                "scope": "thread",
                "threadId": "task-42",
                "targetTerminal": bad_target,
                "requestId": "req-bad"
            }))
            .unwrap();
            assert!(resolve(&list, &bad_req, "").is_err(), "expected {bad_target} to be rejected");
        }

        let wrong_task: StopRequest = serde_json::from_value(json!({
            "scope": "thread",
            "threadId": "task-999",
            "targetTerminal": "t-rev",
            "requestId": "req-wrong"
        }))
        .unwrap();
        assert!(resolve(&list, &wrong_task, "").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn locked_fast_stop_sends_esc_once_for_quick_and_thread_reviewer_with_dedup() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let ledger = tmp.path().join("ledger");
        std::fs::create_dir_all(&ledger).unwrap();
        let keys_log = tmp.path().join("hc-keys.log");
        let hc_bin = tmp.path().join("hc");

        std::fs::write(
            &hc_bin,
            format!(
                r#"#!/bin/sh
cmd="$1"
shift
case "$cmd" in
  ls)
    printf '{{"terminals":[{{"address":"t-qk1","name":"quick-q-20260101-ab12","state":"live","created_ms":100,"turn":3,"status":{{"state":"working"}},"labels":{{"quick":"q-20260101-ab12","dudu.role":"quick"}}}},{{"address":"t-wrk","state":"live","created_ms":200,"turn":5,"status":{{"state":"working"}},"labels":{{"task":"task-77"}}}},{{"address":"t-rev","state":"live","created_ms":300,"turn":2,"status":{{"state":"working"}},"labels":{{"task":"task-77","dudu.role":"reviewer"}}}}]}}\n'
    exit 0
    ;;
  keys)
    printf '%s\n' "$*" >> "{log}"
    printf '{{"ok":true}}\n'
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
"#,
                log = keys_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hc_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let core = HostCore::new_with_env(ResolvedEnv {
            home_dir: tmp.path().to_path_buf(),
            path: "/usr/bin:/bin".to_string(),
            ledger_home: ledger,
            hc_path: Some(hc_bin),
            ..Default::default()
        });

        // 1. Quick stop by quickId resolves t-qk1, sends esc once, and deduplicates repeat requestId
        let q_req1: StopRequest = serde_json::from_value(json!({
            "scope": "quick",
            "quickId": "q-20260101-ab12",
            "requestId": "stop-q-1"
        }))
        .unwrap();
        stop(&core, q_req1).await.unwrap();

        let q_req_dup: StopRequest = serde_json::from_value(json!({
            "scope": "quick",
            "quickId": "q-20260101-ab12",
            "requestId": "stop-q-1"
        }))
        .unwrap();
        stop(&core, q_req_dup).await.unwrap();

        // 2. Thread stop targeting Reviewer sends esc ONLY to t-rev, leaving t-wrk untouched
        let rev_req: StopRequest = serde_json::from_value(json!({
            "scope": "thread",
            "threadId": "task-77",
            "role": "reviewer",
            "targetTerminal": "t-rev",
            "requestId": "stop-rev-1"
        }))
        .unwrap();
        stop(&core, rev_req).await.unwrap();

        let logged = std::fs::read_to_string(&keys_log).unwrap();
        let lines: Vec<&str> = logged.lines().collect();
        assert_eq!(lines.len(), 2, "expected exactly 2 esc deliveries (quick + reviewer), got: {lines:?}");
        assert!(lines[0].contains("t-qk1") && lines[0].contains("esc"), "line0: {}", lines[0]);
        assert!(lines[1].contains("t-rev") && lines[1].contains("esc"), "line1: {}", lines[1]);
        assert!(!logged.contains("t-wrk"), "worker terminal must never be interrupted: {logged}");
    }
}
