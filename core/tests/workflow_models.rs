//! I27: the built-in workflow's models are in the agents' catalogs, recorded in `catalogs.json` from the real CLIs.
mod common;

use std::collections::BTreeMap;

use common::workdir;
use ely::acp::AcpError;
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

/// I27: every model of the built-in workflow is in the catalog its agent offers today; an agent that is not installed or not logged in is skipped, saying so, and with every agent skipped the test fails.
#[tokio::test]
#[ignore = "runs the real installed claude, codex and agy CLIs"]
async fn i27_the_real_agents_offer_the_builtin_workflow_models() {
    let dir = workdir("i27-catalogs");
    std::fs::create_dir_all(&dir).unwrap();
    let decls = agents::builtin();
    let (mut skipped, mut missing, mut checked) = (Vec::new(), Vec::new(), 0);
    for role in ely::workflow::builtin().roles {
        let decl = decls.iter().find(|d| d.id == role.agent).unwrap_or_else(|| panic!("no built-in agent {}", role.agent));
        let model = role.model.unwrap_or_else(|| panic!("role {} names no model", role.name));
        if let Err(e) = which::which(&decl.detect) {
            skipped.push(format!("{}: not installed: {e}", role.agent));
            continue;
        }
        match agents::catalog(decl, &dir).await.1 {
            Ok(catalog) => {
                checked += 1;
                let ids: Vec<String> = catalog.models.into_iter().map(|c| c.id).collect();
                println!("CHECKED {} ({}): {model}: {}", role.name, role.agent, ids.contains(&model));
                if !ids.contains(&model) {
                    missing.push(format!("{} ({}): {model} not in {ids:?}", role.name, role.agent));
                }
            }
            Err(e @ AcpError::NeedsLogin(_)) => skipped.push(format!("{}: {e}", role.agent)),
            Err(e) => panic!("{}: {e}", role.agent),
        }
    }
    std::fs::remove_dir_all(&dir).unwrap();
    for why in &skipped {
        println!("SKIPPED {why}");
    }
    assert!(checked > 0, "no agent could be asked: {skipped:?}");
    assert_eq!(missing, Vec::<String>::new());
}
