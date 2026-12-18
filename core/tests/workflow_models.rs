//! I27: the built-in workflow's models are in the agents' catalogs, recorded in `catalogs.json` from the real CLIs.
mod common;

use std::collections::BTreeMap;

use common::workdir;
use ely::agents;

fn recorded() -> BTreeMap<String, Vec<String>> {
    serde_json::from_str(include_str!("catalogs.json")).unwrap()
}

/// I27: every role of the built-in workflow names a model, and that model is an id its agent's recorded catalog offers.
#[test]
fn i27_builtin_workflow_models_are_in_the_recorded_catalogs() {
    let catalogs = recorded();
    for role in ely::workflow::builtin().roles {
        let model = role.model.unwrap_or_else(|| panic!("role {} names no model", role.name));
        let ids = catalogs.get(&role.agent).unwrap_or_else(|| panic!("no recorded catalog for {}", role.agent));
        assert!(ids.contains(&model), "{} ({}): {model} not in {ids:?}", role.name, role.agent);
    }
}

/// I27: the recorded catalogs are what the installed claude, codex and agy offer today.
#[tokio::test]
#[ignore = "runs the real installed claude, codex and agy CLIs"]
async fn i27_recorded_catalogs_match_the_real_agents() {
    let dir = workdir("i27-catalogs");
    std::fs::create_dir_all(&dir).unwrap();
    let decls = agents::builtin();
    let mut live = BTreeMap::new();
    for agent in recorded().keys() {
        let decl = decls.iter().find(|d| d.id == *agent).unwrap_or_else(|| panic!("no built-in agent {agent}"));
        let catalog = agents::catalog(decl, &dir).await.1.unwrap_or_else(|e| panic!("{agent}: {e}"));
        live.insert(agent.clone(), catalog.models.into_iter().map(|c| c.id).collect::<Vec<_>>());
    }
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(live, recorded(), "update core/tests/catalogs.json from the live catalogs");
}
