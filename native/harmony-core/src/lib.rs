use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::io::{self, BufRead, Write};

mod router_imports;

pub const PROTOCOL_VERSION: u64 = 1;
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_DOCUMENTS: usize = 5_000;
pub const MAX_PATHS: usize = 50_000;
pub const MAX_ENTRIES: usize = 50_000;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const EXCLUDED_DIRECTORIES: [&str; 5] = ["build", ".hvigor", "oh_modules", "node_modules", ".git"];

#[derive(Debug)]
pub struct InvalidEnvelope;

#[derive(Debug)]
struct MethodError {
    code: &'static str,
    message: &'static str,
}

impl MethodError {
    fn invalid_params() -> Self {
        Self {
            code: "invalid_params",
            message: "Request parameters are invalid.",
        }
    }

    fn limit() -> Self {
        Self {
            code: "limit_exceeded",
            message: "Request exceeds the operation limit.",
        }
    }
}

fn error_response(id: u64, code: &str, message: &str) -> Value {
    json!({ "protocol": PROTOCOL_VERSION, "id": id, "error": { "code": code, "message": message } })
}

fn owned_object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    // json! serializes expression values by reference. Moving completed arrays
    // here avoids copying every nested resource again at each envelope layer.
    Value::Object(
        fields
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

/// Invalid envelopes have no trustworthy correlation ID; the caller must retire the stream.
pub fn handle_request(request: Value) -> Result<Value, InvalidEnvelope> {
    let object = request.as_object().ok_or(InvalidEnvelope)?;
    let id = object
        .get("id")
        .and_then(Value::as_f64)
        .ok_or(InvalidEnvelope)?;
    if !(0.0..=MAX_SAFE_INTEGER).contains(&id) || id.fract() != 0.0 {
        return Err(InvalidEnvelope);
    }
    let id = id as u64;
    if object.get("protocol").and_then(Value::as_f64) != Some(PROTOCOL_VERSION as f64) {
        return Ok(error_response(
            id,
            "protocol_mismatch",
            "Unsupported protocol version.",
        ));
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return Ok(error_response(
            id,
            "invalid_params",
            "Request method must be a string.",
        ));
    };
    let Some(params) = object.get("params").and_then(Value::as_object) else {
        return Ok(error_response(
            id,
            "invalid_params",
            "Request parameters must be an object.",
        ));
    };

    let result = match method {
        "hello" => Ok(json!({
            "name": "harmony-core",
            "version": env!("CARGO_PKG_VERSION"),
            "capabilities": ["classifyFiles", "parseResources", "analyzeRouterImports"],
            "maxRequestBytes": MAX_FRAME_BYTES,
        })),
        "classifyFiles" => classify_files(params),
        "parseResources" => parse_resources(params),
        "analyzeRouterImports" => router_imports::analyze_documents(params),
        _ => Err(MethodError {
            code: "method_not_found",
            message: "Unsupported operation.",
        }),
    };

    Ok(match result {
        Ok(result) => owned_object([
            ("protocol", PROTOCOL_VERSION.into()),
            ("id", id.into()),
            ("result", result),
        ]),
        Err(error) => error_response(id, error.code, error.message),
    })
}

fn string_param<'a>(params: &'a Map<String, Value>, field: &str) -> Result<&'a str, MethodError> {
    params
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(MethodError::invalid_params)
}

fn array_param<'a>(
    params: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a [Value], MethodError> {
    params
        .get(field)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(MethodError::invalid_params)
}

fn normalize_path(path: &str) -> Cow<'_, str> {
    if path.contains('\\') {
        let mut normalized = path.replace('\\', "/");
        normalized.truncate(normalized.trim_end_matches('/').len());
        Cow::Owned(normalized)
    } else {
        Cow::Borrowed(path.trim_end_matches('/'))
    }
}

fn classify_path(root_prefix: &str, path: &str) -> Option<Value> {
    let normalized = normalize_path(path);
    let relative = normalized.strip_prefix(root_prefix)?;
    let parts: Vec<_> = relative.split('/').collect();
    if parts[..parts.len().saturating_sub(1)]
        .iter()
        .any(|part| EXCLUDED_DIRECTORIES.contains(part))
    {
        return None;
    }

    let root_kind = match relative {
        "build-profile.json5" => Some("buildProfile"),
        "oh-package.json5" => Some("ohPackage"),
        "AppScope/app.json5" => Some("appJson"),
        "hvigor/hvigor-config.json5" => Some("hvigorConfig"),
        "hvigorw" | "hvigorw.bat" => Some("hvigorScript"),
        _ => None,
    };
    if let Some(kind) = root_kind {
        return Some(owned_object([
            ("path", normalized.into_owned().into()),
            ("kind", kind.into()),
        ]));
    }

    let kind = if parts.len() >= 2 && parts[1] == "oh-package.json5" {
        "ohPackage"
    } else if parts.len() >= 4
        && parts[1] == "src"
        && parts[2] == "main"
        && parts[3] == "module.json5"
    {
        "moduleJson"
    } else if parts.len() >= 5
        && parts[1] == "src"
        && parts[2] == "main"
        && parts[3] == "ets"
        && normalized.ends_with(".ets")
    {
        "arkts"
    } else if parts.len() >= 5 && parts[1] == "src" && parts[2] == "main" && parts[3] == "resources"
    {
        "resource"
    } else {
        return None;
    };
    let module = Value::String(parts[0].to_owned());
    Some(owned_object([
        ("path", normalized.into_owned().into()),
        ("kind", kind.into()),
        ("module", module),
    ]))
}

fn classify_files(params: &Map<String, Value>) -> Result<Value, MethodError> {
    let root = normalize_path(string_param(params, "rootPath")?);
    let root_prefix = format!("{root}/");
    let paths = array_param(params, "paths")?;
    if paths.len() > MAX_PATHS {
        return Err(MethodError::limit());
    }
    let mut files = Vec::new();
    for value in paths {
        let path = value.as_str().ok_or_else(MethodError::invalid_params)?;
        if let Some(file) = classify_path(&root_prefix, path) {
            files.push(file);
        }
    }
    // JS localeCompare and Map last-write semantics stay in the adapter; sorting
    // or deduplicating here would change behavior for Unicode paths and duplicates.
    Ok(owned_object([("files", Value::Array(files))]))
}

fn has_equivalent_numbers(value: &Value) -> bool {
    match value {
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|number| number.is_finite() && number.abs() <= MAX_SAFE_INTEGER),
        Value::Array(values) => values.iter().all(has_equivalent_numbers),
        Value::Object(values) => values.values().all(has_equivalent_numbers),
        _ => true,
    }
}

enum ResourceError {
    Unsupported,
    LimitExceeded,
}

fn resource_entries(resource_type: &str, content: &str) -> Result<Vec<Value>, ResourceError> {
    // JS accepts some inputs serde_json rejects (large exponents, deep nesting,
    // and lone surrogates). The TS implementation decides their existing behavior.
    let root: Value = serde_json::from_str(content).map_err(|_| ResourceError::Unsupported)?;
    let Value::Object(mut root) = root else {
        return Err(ResourceError::Unsupported);
    };
    let rows = match root.remove(resource_type) {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(rows)) => rows,
        _ => return Err(ResourceError::Unsupported),
    };
    if rows.len() > MAX_ENTRIES {
        return Err(ResourceError::LimitExceeded);
    }
    let mut entries = Vec::with_capacity(rows.len());
    for row in rows {
        let Value::Object(mut row) = row else {
            return Err(ResourceError::Unsupported);
        };
        let Some(Value::String(name)) = row.remove("name") else {
            return Err(ResourceError::Unsupported);
        };
        let mut entry = owned_object([
            ("key", format!("app.{resource_type}.{name}").into()),
            ("type", resource_type.into()),
            ("name", name.into()),
        ]);
        if let Some(value) = row.remove("value") {
            if !has_equivalent_numbers(&value) {
                return Err(ResourceError::Unsupported);
            }
            entry
                .as_object_mut()
                .expect("Resource entry is an object")
                .insert("value".to_owned(), value);
        }
        entries.push(entry);
    }
    Ok(entries)
}

fn parse_resources(params: &Map<String, Value>) -> Result<Value, MethodError> {
    let documents = array_param(params, "documents")?;
    if documents.len() > MAX_DOCUMENTS {
        return Err(MethodError::limit());
    }
    let mut results = Vec::with_capacity(documents.len());
    let mut count = 0;
    for document in documents {
        let document = document
            .as_object()
            .ok_or_else(MethodError::invalid_params)?;
        let id = string_param(document, "id")?;
        let resource_type = string_param(document, "type")?;
        let content = string_param(document, "content")?;
        match resource_entries(resource_type, content) {
            Ok(entries) => {
                count += entries.len();
                if count > MAX_ENTRIES {
                    return Err(MethodError::limit());
                }
                results.push(owned_object([
                    ("id", id.into()),
                    ("entries", Value::Array(entries)),
                ]));
            }
            // Whole-document fallback preserves TS's behavior if an irregular
            // later entry throws after earlier entries have already been indexed.
            Err(ResourceError::Unsupported) => {
                results.push(json!({ "id": id, "entries": [], "fallback": true }))
            }
            Err(ResourceError::LimitExceeded) => return Err(MethodError::limit()),
        }
    }
    Ok(owned_object([("documents", Value::Array(results))]))
}

fn read_frame(reader: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Incomplete frame",
                ))
            };
        }
        let end = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |index| index + 1);
        // read_line/read_until can allocate without a bound before a delimiter arrives.
        if frame.len() + end > MAX_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Frame limit exceeded",
            ));
        }
        let complete = available[end - 1] == b'\n';
        frame.extend_from_slice(&available[..end]);
        reader.consume(end);
        if complete {
            return Ok(Some(frame));
        }
    }
}

pub fn serve(mut reader: impl BufRead, mut writer: impl Write) -> io::Result<()> {
    while let Some(frame) = read_frame(&mut reader)? {
        let request = serde_json::from_slice(&frame)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid JSON frame"))?;
        let response = handle_request(request)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid envelope"))?;
        let mut encoded = serde_json::to_vec(&response)?;
        if encoded.len() + 1 > MAX_FRAME_BYTES {
            let id = response["id"].as_u64().expect("Response ID was validated");
            encoded = serde_json::to_vec(&error_response(
                id,
                "response_too_large",
                "Response exceeds the frame limit.",
            ))?;
        }
        encoded.push(b'\n');
        writer.write_all(&encoded)?;
        writer.flush()?;
    }
    Ok(())
}
