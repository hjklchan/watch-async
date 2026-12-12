use serde_json::Value;
use watch_sync_server::{
    auth,
    protocol::{ClientFrame, CreateRoom, ServerFrame},
};

fn json_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| json_equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| json_equal(value, other)))
        }
        _ => left == right,
    }
}

#[test]
fn shared_protocol_examples_roundtrip() {
    let corpus: Value =
        serde_json::from_str(include_str!("../../protocol/examples/contract.json")).unwrap();
    for value in corpus["create"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<CreateRoom>(value.clone())
                .unwrap()
                .valid()
        );
    }
    for value in corpus["client"].as_array().unwrap() {
        let frame: ClientFrame = serde_json::from_value(value.clone()).unwrap();
        let roundtrip = serde_json::to_value(frame).unwrap();
        assert!(json_equal(&roundtrip, value));
    }
    for value in corpus["server"].as_array().unwrap() {
        let frame: ServerFrame = serde_json::from_value(value.clone()).unwrap();
        assert!(json_equal(&serde_json::to_value(frame).unwrap(), value));
    }
    for value in corpus["invalidClient"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<ClientFrame>(value.clone()).is_err(),
            "Malformed frame was accepted"
        );
    }
}

#[test]
fn credentials_are_separate_and_invites_normalize() {
    let first = auth::room_code().unwrap();
    let second = auth::room_code().unwrap();
    assert_ne!(first, second);
    assert_eq!(first.len(), 16);
    let token = auth::host_token().unwrap();
    assert_eq!(token.len(), 43);
    assert!(auth::verify_token(&token, &auth::token_digest(&token)));
    assert!(!auth::verify_token(
        &auth::host_token().unwrap(),
        &auth::token_digest(&token)
    ));
    assert_eq!(
        auth::normalize_room_code("abcd-efgh-ijkl-mnop"),
        Some("ABCDEFGHIJKLMNOP".into())
    );
    assert!(auth::normalize_room_code("bad").is_none());
}
