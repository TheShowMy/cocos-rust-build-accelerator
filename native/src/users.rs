use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
pub struct Request {
    // Order is significant. Keep each live AssetDB's enumeration order.
    dependencies: Vec<(String, Vec<String>)>,
    // Only ordinary image families with exactly one frame and one texture.
    frames: Vec<(String, String, String)>,
    pacs: Vec<String>,
}

/// Index only the types queried by the 3.8.8 atlas pass. An omitted UUID
/// deliberately falls back to Creator (e.g. references to a raw image).
pub fn index(input: &Request) -> HashMap<&str, Vec<&str>> {
    let mut users: HashMap<&str, Vec<&str>> = HashMap::new();
    for (owner, deps) in &input.dependencies {
        for id in deps {
            let row = users.entry(id).or_default();
            // One inclusion test per owner in the stock lookup.
            if row.last().copied() != Some(owner.as_str()) {
                row.push(owner);
            }
        }
    }
    let mut result = HashMap::new();
    let lookup = |id: &str| users.get(id).cloned().unwrap_or_default();
    for pac in &input.pacs {
        result.insert(pac.as_str(), lookup(pac));
    }
    for (frame, texture, image) in &input.frames {
        if frame.strip_suffix("@f9941") != Some(image.as_str())
            || texture.strip_suffix("@6c48a") != Some(image.as_str())
        {
            continue;
        }
        let frame_users = lookup(frame);
        let texture_users = lookup(texture);
        // The image query in 3.8.8 includes users of its sub-assets, excluding
        // the two internal links. Delegate nontrivial cases to Creator itself.
        if lookup(image) == [texture.as_str()] && texture_users == [frame.as_str()] {
            result.insert(image.as_str(), frame_users.clone());
        }
        result.insert(frame.as_str(), frame_users);
        result.insert(texture.as_str(), texture_users);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_images_and_preserves_owner_order_without_duplicate_edges() {
        let request = serde_json::from_value(json!({
            "dependencies": [
                ["pic@6c48a", ["pic"]],
                ["pic@f9941", ["pic@6c48a"]],
                ["second", ["pic@f9941", "pac", "pic@f9941"]],
                ["first", ["pic@f9941"]]
            ],
            "frames": [["pic@f9941","pic@6c48a","pic"]],
            "pacs": ["pac","empty"]
        }))
        .unwrap();
        let r = index(&request);
        assert_eq!(r["pic"], ["second", "first"]);
        assert_eq!(r["pic@f9941"], r["pic"]);
        assert_eq!(r["pic@6c48a"], ["pic@f9941"]);
        assert_eq!(r["pac"], ["second"]);
        assert!(r["empty"].is_empty());
    }

    #[test]
    fn leaves_extra_image_users_and_unknown_shapes_to_creator() {
        let request = serde_json::from_value(json!({
            "dependencies": [
                ["a@6c48a", ["a"]],
                ["a@f9941", ["a@6c48a"]],
                ["b@6c48a", ["b"]],
                ["b@f9941", ["b@6c48a"]],
                ["other", ["a", "b@6c48a"]]
            ],
            "frames": [["a@f9941","a@6c48a","a"],["b@f9941","b@6c48a","b"],["x","y","z"]],
            "pacs": []
        }))
        .unwrap();
        let r = index(&request);
        assert_eq!(r["b@6c48a"], ["b@f9941", "other"]);
        assert!(r["a@f9941"].is_empty());
        for key in ["a", "b", "x", "y", "z"] {
            assert!(!r.contains_key(key));
        }
    }
}
