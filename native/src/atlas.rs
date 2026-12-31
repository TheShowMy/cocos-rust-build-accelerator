use anyhow::{Result, ensure};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
pub struct Request {
    // Each row is an asset DB URL plus its filterUnused flag.
    pacs: Vec<(String, bool)>,
    // UUID, parent image URL, packable flag. Returned indices refer to this exact order.
    frames: Vec<(String, String, bool)>,
    included: Option<HashSet<String>>,
}

pub fn plan(req: Request) -> Result<Vec<Vec<usize>>> {
    let mut owners = HashMap::with_capacity(req.pacs.len());
    for (i, (url, filter)) in req.pacs.iter().enumerate() {
        let (dir, _) = url
            .rsplit_once('/')
            .ok_or_else(|| anyhow::anyhow!("invalid PAC URL"))?;
        ensure!(
            url.starts_with("db://") && url.ends_with(".pac"),
            "unknown PAC path"
        );
        ensure!(
            owners.insert(dir, (i, *filter)).is_none(),
            "ambiguous PAC directory {dir}"
        );
    }
    let mut result = vec![Vec::new(); req.pacs.len()];
    for (index, (uuid, url, packable)) in req.frames.iter().enumerate() {
        if !packable {
            continue;
        }
        let mut cursor = url.as_str();
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            if let Some(&(owner, filter)) = owners.get(parent) {
                if !filter || req.included.as_ref().is_none_or(|set| set.contains(uuid)) {
                    result[owner].push(index);
                }
                // A nested PAC owns its whole subtree, even if its own filter excludes a frame.
                break;
            }
            cursor = parent;
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nearest_parent_filters_and_preserves_input_order() {
        let input = json!({
            "pacs": [["db://assets/a/auto.pac", false], ["db://assets/a/sub/auto.pac", true]],
            "frames": [
                ["a", "db://assets/a/test.png", true],
                ["b", "db://assets/a/sub/deep/test.png", true],
                ["c", "db://assets/ab/test.png", true],
                ["d", "db://assets/a/disabled.png", false],
                ["e", "db://assets/a/sub/e.png", true],
                ["f", "db://assets/a/雪.png", true]
            ],
            "included": ["b", "c", "d"]
        });
        assert_eq!(
            plan(serde_json::from_value(input).unwrap()).unwrap(),
            [vec![0, 5], vec![1]]
        );
    }

    #[test]
    fn refuses_ambiguous_ownership() {
        let input = json!({
            "pacs": [["db://assets/a/x.pac", true], ["db://assets/a/y.pac", false]],
            "frames": []
        });
        assert!(plan(serde_json::from_value(input).unwrap()).is_err());
    }
}
