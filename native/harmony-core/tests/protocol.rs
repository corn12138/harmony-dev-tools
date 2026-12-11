use harmony_core::{handle_request, serve, MAX_DOCUMENTS, MAX_ENTRIES, MAX_FRAME_BYTES, MAX_PATHS};
use serde_json::{json, Value};
use std::io::{self, Cursor};

fn request(method: &str, params: Value) -> Value {
    handle_request(json!({ "protocol": 1, "id": 7, "method": method, "params": params })).unwrap()
}

fn resources(content: &str) -> Value {
    request(
        "parseResources",
        json!({ "documents": [{ "id": "file:///string.json", "type": "string", "content": content }] }),
    )
}

#[test]
fn handshake_identifies_the_exact_wire_contract() {
    let response = request("hello", json!({}));
    assert_eq!(response["id"], 7);
    assert_eq!(response["protocol"], 1);
    assert_eq!(response["result"]["name"], "harmony-core");
    assert_eq!(response["result"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        response["result"]["capabilities"],
        json!(["classifyFiles", "parseResources", "analyzeRouterImports"])
    );
    assert_eq!(response["result"]["maxRequestBytes"], MAX_FRAME_BYTES);
}

#[test]
fn classifies_existing_root_and_module_file_kinds_without_sorting() {
    let paths = [
        "entry/src/main/ets/pages/Index.ets",
        "build-profile.json5",
        "oh-package.json5",
        "AppScope/app.json5",
        "hvigor/hvigor-config.json5",
        "hvigorw",
        "hvigorw.bat",
        "feature/oh-package.json5",
        "feature/src/main/module.json5",
        "entry/src/main/resources/base/element/string.json",
        "entry/src/main/ets/pages/Index.ets",
    ];
    let full_paths: Vec<_> = paths.iter().map(|path| format!("/repo/{path}")).collect();
    let response = request(
        "classifyFiles",
        json!({ "rootPath": "/repo/", "paths": full_paths }),
    );
    let files = response["result"]["files"].as_array().unwrap();
    let kinds: Vec<_> = files
        .iter()
        .map(|file| file["kind"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        [
            "arkts",
            "buildProfile",
            "ohPackage",
            "appJson",
            "hvigorConfig",
            "hvigorScript",
            "hvigorScript",
            "ohPackage",
            "moduleJson",
            "resource",
            "arkts"
        ]
    );
    assert_eq!(files[0], files[10]);
    assert_eq!(files[0]["module"], "entry");
    assert!(files[1].get("module").is_none());
}

#[test]
fn normalizes_windows_separators_and_uses_exact_directory_components() {
    let response = request(
        "classifyFiles",
        json!({
            "rootPath": "C:\\build\\repo\\",
            "paths": [
                "C:\\build\\repo\\entry\\src\\main\\ets\\Page.ets",
                "C:\\build\\repo\\build\\src\\main\\ets\\Generated.ets",
                "C:\\build\\repo\\builder\\src\\main\\ets\\Page.ets",
                "C:\\build\\repo\\entry\\src\\main\\resources\\oh_modules\\x.json",
                "C:\\build\\repo-other\\entry\\src\\main\\ets\\Page.ets",
            ],
        }),
    );
    let files = response["result"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(
        files[0]["path"],
        "C:/build/repo/entry/src/main/ets/Page.ets"
    );
    assert_eq!(files[1]["module"], "builder");
}

#[test]
fn ignores_generated_trees_outside_roots_and_unrelated_languages() {
    let mut paths: Vec<String> = ["build", ".hvigor", "oh_modules", "node_modules", ".git"]
        .iter()
        .map(|directory| format!("/repo/{directory}/src/main/ets/Generated.ets"))
        .collect();
    paths.extend(
        [
            "/other/build-profile.json5",
            "/repo/entry/src/main/cangjie/File.cj",
            "/repo/README.md",
        ]
        .map(str::to_owned),
    );
    assert_eq!(
        request(
            "classifyFiles",
            json!({ "rootPath": "/repo", "paths": paths })
        )["result"]["files"],
        json!([])
    );
    assert_eq!(
        request(
            "classifyFiles",
            json!({ "rootPath": "/", "paths": ["/build-profile.json5"] })
        )["result"]["files"][0]["kind"],
        "buildProfile"
    );
}

#[test]
fn resource_batch_preserves_documents_duplicates_and_arbitrary_json_values() {
    let response = request(
        "parseResources",
        json!({ "documents": [
        { "id": "same", "type": "string", "content": r#"{"string":[{"name":"hello","value":"first"},{"name":"hello","value":"last"},{"name":"missing"}]}"# },
        { "id": "same", "type": "plural", "content": r#"{"plural":[{"name":"items","value":[{"quantity":"one","value":"一"},{"quantity":"other","value":false}]}]}"# },
    ] }),
    );
    let documents = response["result"]["documents"].as_array().unwrap();
    assert_eq!(documents.len(), 2);
    assert_eq!(documents[0]["id"], documents[1]["id"]);
    assert_eq!(documents[0]["entries"][0]["key"], "app.string.hello");
    assert_eq!(documents[0]["entries"][1]["value"], "last");
    assert!(documents[0]["entries"][2].get("value").is_none());
    assert_eq!(documents[1]["entries"][0]["value"][1]["value"], false);
}

#[test]
fn resource_values_keep_object_member_order_and_duplicate_key_last_value() {
    let response = resources(r#"{"string":[{"name":"x","value":{"z":0,"a":1,"z":2,"b":3}}]}"#);
    let value = &response["result"]["documents"][0]["entries"][0]["value"];
    assert_eq!(
        serde_json::to_string(value).unwrap(),
        r#"{"z":2,"a":1,"b":3}"#
    );
    let response = resources(r#"{"string":[],"string":[{"name":"last","value":"wins"}]}"#);
    assert_eq!(
        response["result"]["documents"][0]["entries"][0]["name"],
        "last"
    );
}

#[test]
fn missing_and_null_resource_arrays_are_empty() {
    for content in ["{}", r#"{"string":null}"#] {
        let response = resources(content);
        assert_eq!(response["result"]["documents"][0]["entries"], json!([]));
        assert!(response["result"]["documents"][0].get("fallback").is_none());
    }
}

#[test]
fn irregular_or_incompatible_documents_require_ts_fallback_without_partial_results() {
    for content in [
        r#"{"string":[{"name":"first","value":"retained by TS"},null]}"#,
        r#"{"string":[{"name":42}]}"#,
        r#"{"string":[{"value":"missing name"}]}"#,
        r#"{"string":"iterable in JavaScript"}"#,
        r#"{"string":[{"name":"huge","value":9007199254740993}]}"#,
        r#"{"string":[{"name":"huge","value":1e400}]}"#,
        r#"{"string":[{"name":"surrogate","value":"\ud800"}]}"#,
        "not JSON",
        "null",
        "[]",
    ] {
        let response = resources(content);
        let result = &response["result"]["documents"][0];
        assert_eq!(result["fallback"], true, "{content}");
        assert_eq!(result["entries"], json!([]), "{content}");
    }
}

#[test]
fn preserves_supported_double_values_and_negative_zero() {
    let response = resources(
        r#"{"string":[{"name":"zero","value":-0},{"name":"decimal","value":0.10000000000000001},{"name":"max","value":9007199254740991}]}"#,
    );
    let entries = &response["result"]["documents"][0]["entries"];
    assert!(entries[0]["value"].as_f64().unwrap().is_sign_negative());
    assert_eq!(entries[1]["value"].as_f64().unwrap(), 0.1);
    assert_eq!(entries[2]["value"].as_u64().unwrap(), 9_007_199_254_740_991);
}

#[test]
fn parameter_errors_are_correlated_and_do_not_include_input_text() {
    for (method, params) in [
        (
            "classifyFiles",
            json!({ "rootPath": "/repo", "paths": [42] }),
        ),
        ("classifyFiles", json!({ "paths": [] })),
        (
            "parseResources",
            json!({ "documents": [{ "id": "secret-path", "content": "SECRET" }] }),
        ),
    ] {
        let response = request(method, params);
        assert_eq!(response["id"], 7);
        assert_eq!(response["error"]["code"], "invalid_params");
        assert!(!response.to_string().contains("SECRET"));
        assert!(!response.to_string().contains("secret-path"));
    }
    assert_eq!(
        request("unknown", json!({}))["error"]["code"],
        "method_not_found"
    );
    assert_eq!(
        handle_request(json!({ "protocol": 2, "id": 7, "method": "hello", "params": {} })).unwrap()
            ["error"]["code"],
        "protocol_mismatch"
    );
    assert!(handle_request(json!({ "protocol": 1, "id": 9_007_199_254_740_992_u64 })).is_err());
}

#[test]
fn operation_limits_reject_without_truncation() {
    assert_eq!(
        request(
            "classifyFiles",
            json!({ "rootPath": "/repo", "paths": vec!["/repo/hvigorw"; MAX_PATHS + 1] })
        )["error"]["code"],
        "limit_exceeded"
    );
    let document = json!({ "id": "x", "type": "string", "content": "{}" });
    assert_eq!(
        request(
            "parseResources",
            json!({ "documents": vec![document; MAX_DOCUMENTS + 1] })
        )["error"]["code"],
        "limit_exceeded"
    );
    let content = json!({ "string": vec![json!({ "name": "x" }); MAX_ENTRIES + 1] }).to_string();
    assert_eq!(resources(&content)["error"]["code"], "limit_exceeded");
}

#[test]
fn stream_handles_multiple_requests_and_recovers_from_method_errors() {
    let input = concat!(
        "{\"protocol\":1,\"id\":1,\"method\":\"unknown\",\"params\":{}}\n",
        "{\"protocol\":1,\"id\":2,\"method\":\"hello\",\"params\":{}}\r\n",
    );
    let mut output = Vec::new();
    serve(Cursor::new(input), &mut output).unwrap();
    let output = String::from_utf8(output).unwrap();
    let lines: Vec<Value> = output
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["error"]["code"], "method_not_found");
    assert_eq!(lines[1]["id"], 2);
    assert_eq!(lines[1]["result"]["name"], "harmony-core");
}

#[test]
fn stream_fails_closed_on_incomplete_oversized_and_malformed_frames() {
    for input in [
        b"not JSON\n".to_vec(),
        b"{}".to_vec(),
        vec![b' '; MAX_FRAME_BYTES + 1],
    ] {
        let mut output = Vec::new();
        assert!(serve(Cursor::new(input), &mut output).is_err());
        assert!(output.is_empty());
    }
    let mut output = Vec::new();
    assert!(serve(Cursor::new(Vec::<u8>::new()), &mut output).is_ok());
    assert!(output.is_empty());
}

#[test]
fn output_expansion_returns_a_bounded_error() {
    let content = json!({ "string": [{ "name": "x".repeat(MAX_FRAME_BYTES / 2), "value": "ok" }] })
        .to_string();
    let mut frame = json!({ "protocol": 1, "id": 42, "method": "parseResources", "params": { "documents": [{ "id": "x", "type": "string", "content": content }] } }).to_string();
    frame.push('\n');
    assert!(frame.len() < MAX_FRAME_BYTES);
    let mut output = Vec::new();
    serve(Cursor::new(frame), &mut output).unwrap();
    let response: Value = serde_json::from_slice(&output).unwrap();
    assert_eq!(response["id"], 42);
    assert_eq!(response["error"]["code"], "response_too_large");
    assert!(output.len() < 1024);
}

#[test]
fn write_failure_is_propagated_instead_of_continuing_the_session() {
    struct BrokenWriter;
    impl io::Write for BrokenWriter {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(io::ErrorKind::BrokenPipe.into())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let input = "{\"protocol\":1,\"id\":1,\"method\":\"hello\",\"params\":{}}\n";
    assert_eq!(
        serve(Cursor::new(input), BrokenWriter).unwrap_err().kind(),
        io::ErrorKind::BrokenPipe
    );
}
