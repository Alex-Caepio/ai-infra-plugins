use super::*;

const VIEW_FIELDS: &[&str] = &[
    "target", "compare_base", "scope", "focus", "filter", "certain", "notests", "fit",
    "whole", "auto_lod", "auto_lod_level", "lod", "min_weight", "zoom", "scale",
    "side_tab", "side_pinned", "changes_filter", "member_filter", "patterns", "history",
    "modules", "no_incoming", "spread", "follow", "out", "into", "path", "shared",
    "side", "isolate_active", "isolate_depth", "traced_path", "kinds", "launch", "compare_launch",
    "cycle", "cycle_base", "cycle_return", "pattern", "pattern_return", "pattern_sort",
    "scenario", "scenario_return", "scenario_skip", "skip", "longer", "failing", "run_id", "agent",
];

fn saved_state(state: &V) -> V {
    let mut saved = json!({});
    for field in VIEW_FIELDS {
        if let Some(value) = state.get(*field) {
            saved[*field] = value.clone();
        }
    }
    saved
}

fn restore_state(saved: &V) -> V {
    let mut restored = fresh("");
    for field in VIEW_FIELDS {
        if let Some(value) = saved.get(*field) {
            restored[*field] = value.clone();
        }
    }
    normalize_map_state(restored)
}

fn view_storage_key() -> Option<String> {
    let scope = surface_scope(MODAL_SURFACE);
    (!scope.is_empty()).then(|| format!("graph-map-view-v1:{}", scope.scope_key()))
}

pub(in crate::graph_map) fn saved_modal_snapshot() -> Option<V> {
    let key = view_storage_key()?;
    let snapshot = dom::json_storage(&key);
    (snapshot["state"].is_object() && snapshot["scope_key"] == surface_scope(MODAL_SURFACE).scope_key()).then_some(snapshot)
}

pub(in crate::graph_map) fn saved_modal_state(snapshot: &V) -> V {
    restore_state(&snapshot["state"])
}

pub(in crate::graph_map) fn restore_modal_camera(snapshot: &V) {
    if snapshot["camera"]["plane_w"].as_f64().unwrap_or(0.0) > 0.0
        && snapshot["camera"]["plane_h"].as_f64().unwrap_or(0.0) > 0.0
        && snapshot["camera"]["fit_mode"] == false
    {
        let mut camera = snapshot["camera"].clone();
        camera["needs_measure"] = json!(false);
        m::set(MODAL_SURFACE.camera_key, camera);
    }
}

pub(crate) fn modal_view_snapshot() -> V {
    json!({
        "scope_key": surface_scope(MODAL_SURFACE).scope_key(),
        "project": surface_scope(MODAL_SURFACE).project_id(),
        "state": saved_state(&surface_state(MODAL_SURFACE)),
        "camera": m::data(MODAL_SURFACE.camera_key),
    })
}

pub(crate) fn persist_modal_view() {
    if !open() || !m::data(MODAL_SURFACE.view_key)["nodes"].is_array() {
        return;
    }
    if let Some(key) = view_storage_key() {
        dom::save(&key, Some(&modal_view_snapshot().to_string()));
    }
}

pub(crate) async fn restore_modal_snapshot(snapshot: V) -> bool {
    if !open() || snapshot["scope_key"] != surface_scope(MODAL_SURFACE).scope_key() || !snapshot["state"].is_object() {
        return false;
    }
    let restored = saved_modal_state(&snapshot);
    m::set(MODAL_SURFACE.state_model_key, restored.clone());
    blank();
    restore_modal_camera(&snapshot);
    dom::set_value("graph-map-filter", &m::text(&restored, "filter"));
    sync_modal_lens_and_display(&restored, &V::Null);
    load(false).await;
    true
}

/// Layout data comes from the same plan used by the SVG and dense canvas
/// renderers, including off-screen nodes omitted from the DOM.
pub(crate) fn modal_graph_snapshot() -> V {
    let layout = SURFACE_PLAN_CACHE.with(|cache| {
        let guard = cache.borrow();
        let Some(plan) = guard.get(MODAL_SURFACE.canvas) else { return V::Null; };
        json!({
            "width": plan.width,
            "height": plan.height,
            "nodeWidth": BOX_WIDTH,
            "nodeHeight": BOX_HEIGHT,
            "nodes": plan.nodes.iter().zip(&plan.node_keys).zip(&plan.node_labels).map(|((node, key), label)| {
                json!({"key": key, "label": label, "x": node.x, "y": node.y, "cycle": node.cycle})
            }).collect::<Vec<_>>(),
            "pairs": plan.pairs,
        })
    });
    let mut snapshot = modal_view_snapshot();
    snapshot["view"] = m::data(MODAL_SURFACE.view_key);
    snapshot["layout"] = layout;
    snapshot
}

pub(crate) async fn graph_workbench_action(action: &str, key: &str) -> bool {
    if !open() || key.is_empty() || key.len() > 4096 {
        return false;
    }
    let mut state = surface_state(MODAL_SURFACE);
    match action {
        "compare" => {
            if !key.starts_with("range:") || !key.contains("..") {
                return false;
            }
            state = unfollowed(state);
            state["target"] = json!(key);
            state["compare_base"] = V::Null;
            state["scope"] = json!("");
            state["focus"] = json!("");
            state["side_tab"] = json!("changes");
        }
        "reset" => {
            state = fresh("");
            blank();
        }
        "refresh" => {
            super::state_urls::invalidate_surface_analysis_caches(surface_scope(MODAL_SURFACE).project_id());
            load(false).await;
            return true;
        }
        "open" => {
            state = unfollowed(state);
            if let Some((file, _)) = key.split_once('#') {
                state["scope"] = json!(file);
                state["focus"] = json!(key);
            } else {
                state["scope"] = json!(key);
                state["focus"] = json!("");
            }
            state["side_tab"] = json!("details");
            blank();
        }
        "usages" => {
            state = unfollowed(state);
            state["follow"] = json!(key);
            state["into"] = json!([key]);
            state["out"] = json!([]);
            state["focus"] = json!(key);
            state["side_tab"] = json!("details");
        }
        "blast" => {
            state = unfollowed(state);
            state["focus"] = json!(key);
            if let Some((file, _)) = key.split_once('#') {
                state["scope"] = json!(file);
            } else if !m::array(&m::data(MODAL_SURFACE.view_key)["nodes"]).iter().any(|node| node["path"] == key) {
                state["scope"] = json!(parent(key));
            }
            state["side_tab"] = json!("analysis");
        }
        "cycles" => {
            let Some(cycle) = showing_cycle(state, key) else { return false; };
            state = cycle;
            state["side_tab"] = json!("analysis");
        }
        _ => return false,
    }
    state["filter"] = json!("");
    state["side_pinned"] = json!(true);
    save_surface_state(MODAL_SURFACE, &state);
    dom::set_value("graph-map-filter", "");
    if dom::get("graph-link").is_some_and(|dialog| dialog.has_attribute("open")) {
        dom::dialog("graph-link", false);
    }
    load(false).await;
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_view_keeps_expansions_zoom_and_filters_without_transient_state() {
        let state = json!({
            "scope": "src", "spread": ["src/domain"], "focus": "src/domain/order.ts",
            "zoom": 1.4, "notests": true, "filter": "order", "side_tab": "analysis",
            "cycle": "src/domain/order.ts", "cycle_return": {"scope": "src"},
            "busy": true, "temporary": {"scope": "other"}
        });
        let snapshot = saved_state(&state);
        assert!(snapshot.get("busy").is_none());
        assert!(snapshot.get("temporary").is_none());
        let restored = restore_state(&snapshot);
        assert_eq!(restored["spread"], json!(["src/domain"]));
        assert_eq!(restored["zoom"], 1.4);
        assert_eq!(restored["filter"], "order");
        assert_eq!(restored["side_tab"], "analysis");
        assert_eq!(restored["cycle"], "src/domain/order.ts");
        assert_eq!(restored["cycle_return"]["scope"], "src");
        assert_eq!(restored["auto_lod"], true);
    }
}
