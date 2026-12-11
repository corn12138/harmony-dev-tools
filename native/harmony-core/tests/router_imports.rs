use harmony_core::{handle_request, MAX_DOCUMENTS, MAX_ENTRIES};
use serde_json::{json, Value};

fn request(documents: Value) -> Value {
    handle_request(json!({ "protocol": 1, "id": 9, "method": "analyzeRouterImports", "params": { "documents": documents } })).unwrap()
}

fn scan(content: &str) -> Value {
    request(json!([{ "id": "file.ets", "content": content }]))["result"]["documents"][0].clone()
}

#[test]
fn handles_static_import_forms_without_resolving_local_names() {
    for prefix in [
        "import ",
        "import router from ",
        "import $router from ",
        "import * as router from ",
        "import { default as router, back, } from ",
        "import router, { back as previous } from ",
        "import router, * as all from ",
        "import type Router from ",
        "import type { Router } from ",
        "import type * as Router from ",
        "import { type Router, type Shape as Alias, type as name } from ",
        "import type from ",
        "import {} from ",
    ] {
        let content = format!(
            "{prefix}'@ohos.router';\n@Component struct Page {{ build() {{ Text('hello') }} }}"
        );
        let result = scan(&content);
        assert!(result.get("fallback").is_none(), "{content}");
        assert_eq!(
            result["occurrences"],
            json!([{ "line": 1, "offset": prefix.len() }]),
            "{content}"
        );
    }
}

#[test]
fn preserves_source_order_duplicates_and_unrelated_modules() {
    let content =
        "import x from './router';\nimport '@ohos.router';\nimport r from \"@ohos.router\";";
    let result = scan(content);
    assert_eq!(
        result["occurrences"],
        json!([
            { "line": 2, "offset": content.find("'@ohos.router'").unwrap() },
            { "line": 3, "offset": content.find("\"@ohos.router\"").unwrap() },
        ])
    );
    let response = request(json!([
        { "id": "same", "content": "import '@ohos.router';" },
        { "id": "same", "content": "import 'other';" },
    ]));
    assert_eq!(response["result"]["documents"][0]["id"], "same");
    assert_eq!(response["result"]["documents"][1]["id"], "same");
    assert_eq!(response["result"]["documents"][1]["occurrences"], json!([]));
}

#[test]
fn counts_utf16_offsets_and_typescript_line_terminators() {
    let prefix =
        "\u{feff}// 😀 中文\r\n/* 😀\rxx\n yy\u{2028} zz\u{2029} */\nimport\n legacyRouter\n from ";
    let content = format!("{prefix}'@ohos.router'\n@Component struct Page {{}}");
    let result = scan(&content);
    assert!(result.get("fallback").is_none());
    assert_eq!(
        result["occurrences"],
        json!([{ "line": 9, "offset": prefix.encode_utf16().count() }])
    );
}

#[test]
fn accepts_comments_between_tokens_and_automatic_semicolons() {
    let content = "/* header */import/**/r/*a*/from/*b*/'@ohos.router'//tail\nimport{ x as y }from 'other'\n@Component struct Page {}";
    let result = scan(content);
    assert!(result.get("fallback").is_none());
    assert_eq!(
        result["occurrences"],
        json!([{ "line": 1, "offset": content.find("'@ohos.router'").unwrap() }])
    );
    for content in [
        "",
        " \t\n",
        "// import '@ohos.router';",
        "/* import '@ohos.router'; */",
        "const router = { back() {} }; router.back();",
    ] {
        let result = scan(content);
        assert!(result.get("fallback").is_none(), "{content}");
        assert_eq!(result["occurrences"], json!([]));
    }
}

#[test]
fn uncertain_syntax_falls_back_without_partial_occurrences() {
    for tail in [
        "import router from '@ohos.router",
        "import router from '@ohos.\\u0072outer';",
        "import r = require('@ohos.router');",
        "import('@ohos.router');",
        "import.meta.url;",
        "import r from '@ohos.router' with { type: 'json' };",
        "import r from '@ohos.router'\nassert { type: 'json' };",
        "import r from '@ohos.router' import s from 'other';",
        "import r from '@ohos.router\n';",
        "import 路由 from '@ohos.router';",
        "import { '\\u0072outer' as r } from '@ohos.router';",
        "import { x y } from '@ohos.router';",
        "import class from '@ohos.router';",
        "import type '@ohos.router';",
        "/* incomplete",
        "const example = \"import router from '@ohos.router';\";",
        "const example = `import router from '@ohos.router';`;",
        "const load = import('@ohos.router');",
        "export { default } from '@ohos.router'; import r from '@ohos.router';",
        "function f() { import r from '@ohos.router'; }",
        "imp\\u006frt r from '@ohos.router';",
        "const a = 1;\n\\u0069mport r from '@ohos.router';",
        "const a = 1;\n\\u{69}mport r from '@ohos.router';",
        "const text = '\\u4e2d';",
        "important();",
    ] {
        let content = format!("import '@ohos.router';\n{tail}");
        let result = scan(&content);
        assert_eq!(result["fallback"], true, "{content}");
        assert_eq!(result["occurrences"], json!([]), "{content}");
    }
}

#[test]
fn ordinary_body_escapes_do_not_force_fallback() {
    for tail in [
        "const text = '\\n';",
        "let normalized = value.split('\\\\').join('/');",
        "if (!/^\\d+$/.test(part)) {}",
        "const quote = \"\\\"\"; const hex = '\\x41';",
    ] {
        let content = format!("import '@ohos.router';\n{tail}");
        let result = scan(&content);
        assert_eq!(result.get("fallback"), None, "{content}");
        assert_eq!(
            result["occurrences"],
            json!([{ "line": 1, "offset": 7 }]),
            "{content}"
        );
    }
}

#[test]
fn input_validation_does_not_echo_source_text() {
    for documents in [
        json!({}),
        json!([null]),
        json!([{ "id": "secret", "content": 7 }]),
        json!([{ "content": "secret" }]),
    ] {
        let response = request(documents);
        assert_eq!(response["id"], 9);
        assert_eq!(response["error"]["code"], "invalid_params");
        assert!(!response.to_string().contains("secret"));
    }
}

#[test]
fn document_and_occurrence_limits_fail_without_truncation() {
    let document = json!({ "id": "same", "content": "import '@ohos.router';" });
    assert_eq!(
        request(json!(vec![document; MAX_DOCUMENTS + 1]))["error"]["code"],
        "limit_exceeded"
    );
    let content = "import '@ohos.router';".repeat(MAX_ENTRIES + 1);
    assert_eq!(
        request(json!([{ "id": "many", "content": content }]))["error"]["code"],
        "limit_exceeded"
    );
    let half = "import '@ohos.router';".repeat(MAX_ENTRIES / 2 + 1);
    assert_eq!(
        request(json!([{ "id": "a", "content": half }, { "id": "b", "content": half }]))["error"]
            ["code"],
        "limit_exceeded"
    );
}
