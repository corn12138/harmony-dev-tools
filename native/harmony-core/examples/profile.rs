use harmony_core::{handle_request, MAX_FRAME_BYTES};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read};
use std::time::Instant;

fn percentile(values: &mut [f64], quantile: f64) -> f64 {
    values.sort_by(f64::total_cmp);
    values[((values.len() as f64 * quantile) as usize).min(values.len() - 1)]
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let iterations: usize = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "30".into())
        .parse()?;
    if !(1..=1_000).contains(&iterations) {
        return Err("Iterations must be between 1 and 1000".into());
    }
    // Profiling is a separate executable: production protocol responses carry no
    // timing metadata, and no request content is written to the report.
    let input = io::stdin();
    let mut reader = input.lock();
    loop {
        let mut bytes = Vec::new();
        let read = reader
            .by_ref()
            .take(MAX_FRAME_BYTES as u64 + 1)
            .read_until(b'\n', &mut bytes)?;
        if read == 0 {
            break;
        }
        if read > MAX_FRAME_BYTES || bytes.last() != Some(&b'\n') {
            return Err("Invalid profiling frame size or delimiter".into());
        }
        let mut decode = Vec::new();
        let mut compute = Vec::new();
        let mut encode = Vec::new();
        let mut method = String::new();
        let mut response_bytes = 0;
        for iteration in 0..iterations + 5 {
            let start = Instant::now();
            let request: Value =
                serde_json::from_slice(&bytes).map_err(|_| "Invalid profiling JSON")?;
            let decoded = Instant::now();
            if iteration == 0 {
                method = request["method"]
                    .as_str()
                    .ok_or("Missing method")?
                    .to_owned();
                if !["classifyFiles", "parseResources"].contains(&method.as_str()) {
                    return Err("Unsupported profiling method".into());
                }
            }
            let result = handle_request(request).map_err(|_| "Invalid envelope")?;
            let computed = Instant::now();
            if result.get("error").is_some() {
                return Err("Profiling request failed".into());
            }
            let response = serde_json::to_vec(&result)?;
            let encoded = Instant::now();
            response_bytes = response.len() + 1;
            if iteration >= 5 {
                decode.push((decoded - start).as_secs_f64() * 1_000.0);
                compute.push((computed - decoded).as_secs_f64() * 1_000.0);
                encode.push((encoded - computed).as_secs_f64() * 1_000.0);
            }
        }
        println!(
            "{}",
            json!({
                "method": method, "iterations": iterations, "requestBytes": read, "responseBytes": response_bytes,
                "decode": {"p50Ms": percentile(&mut decode, 0.5), "p95Ms": percentile(&mut decode, 0.95)},
                "compute": {"p50Ms": percentile(&mut compute, 0.5), "p95Ms": percentile(&mut compute, 0.95)},
                "encode": {"p50Ms": percentile(&mut encode, 0.5), "p95Ms": percentile(&mut encode, 0.95)},
                "note": "In-process Rust stages; excludes startup, pipes, Node validation and filesystem access."
            })
        );
    }
    Ok(())
}
