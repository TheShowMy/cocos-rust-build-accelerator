use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

// Roots and priority tiers are supplied by the current Creator build. Unknown
// dependency semantics are represented by null, never by a guess of "no deps".
#[derive(Deserialize)]
pub struct Graph {
    nodes: HashMap<String, Option<Vec<String>>>,
    tiers: Vec<Vec<(String, Vec<String>)>>,
}

#[derive(Serialize, Default)]
pub struct Assignment<'a> {
    name: &'a str,
    assets: Vec<&'a str>,
    redirects: Vec<(&'a str, &'a str)>,
}

#[derive(Serialize, Default)]
pub struct Plan<'a> {
    bundles: Vec<Assignment<'a>>,
    missing: Vec<&'a str>,
}

pub fn plan(input: &Graph) -> Result<Plan<'_>> {
    let mut plan = Plan::default();
    let mut owner = HashMap::new();
    for tier in &input.tiers {
        let start = plan.bundles.len();
        for (name, roots) in tier {
            let mut assignment = Assignment {
                name,
                ..Default::default()
            };
            let mut queue: VecDeque<_> = roots.iter().map(String::as_str).collect();
            let mut seen = HashSet::new();
            ensure!(
                roots.iter().all(|id| input.nodes.contains_key(id)),
                "unknown root in {name}"
            );
            while let Some(id) = queue.pop_front() {
                if !seen.insert(id) {
                    continue;
                }
                let Some(deps) = input.nodes.get(id) else {
                    plan.missing.push(id);
                    continue;
                };
                assignment.assets.push(id);
                if let Some(&other) = owner.get(id) {
                    assignment.redirects.push((id, other));
                    continue;
                }
                let Some(deps) = deps else {
                    bail!("Creator required for {id}")
                };
                queue.extend(deps.iter().map(String::as_str));
            }
            // Cocos sorts the assets getter but keeps redirects in insertion order.
            assignment.assets.sort_unstable();
            plan.bundles.push(assignment);
        }
        // Same-priority bundles do not redirect to each other.
        for b in &plan.bundles[start..] {
            for &id in &b.assets {
                owner.entry(id).or_insert(b.name);
            }
        }
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_peer_copies_stops_at_redirects_and_breaks_cycles() {
        let graph = serde_json::from_value(json!({
            "tiers":[[["first",["a"]],["second",["b"]]], [["third",["c"]]]],
            "nodes":{"a":["d"],"b":["d"],"c":["d","missing","d"],"d":["a"]}
        }))
        .unwrap();
        let result = plan(&graph).unwrap();
        assert_eq!(result.bundles[0].assets, ["a", "d"]);
        assert_eq!(result.bundles[1].assets, ["a", "b", "d"]);
        assert_eq!(result.bundles[2].assets, ["c", "d"]);
        assert_eq!(result.bundles[2].redirects, [("d", "first")]);
        assert_eq!(result.missing, ["missing"]);
    }

    #[test]
    fn refuses_unsupported_reachable_nodes_and_absent_roots() {
        for node in ["x", "y"] {
            let graph = serde_json::from_value(json!({
                "tiers":[[["one",[node]]]], "nodes":{"x":null}
            }))
            .unwrap();
            assert!(plan(&graph).is_err());
        }
    }
}
