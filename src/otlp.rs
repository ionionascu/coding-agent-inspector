//! Decoding of OTLP/HTTP payloads (protobuf and JSON) into simple raw records.

use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{AnyValue, KeyValue, any_value};
use prost::Message;
use serde_json::{Map, Value, json};

#[derive(Debug)]
pub struct RawLog {
    pub resource: Map<String, Value>,
    pub scope: String,
    pub time_ns: u64,
    pub observed_ns: u64,
    pub severity: String,
    pub body: Option<Value>,
    pub attrs: Map<String, Value>,
    pub event_name: String,
}

#[derive(Debug)]
pub struct RawSpan {
    pub resource: Map<String, Value>,
    pub scope: String,
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: String,
    pub name: String,
    pub kind: i64,
    pub start_ns: u64,
    pub end_ns: u64,
    pub attrs: Map<String, Value>,
    pub events: Vec<Value>,
    pub status: Option<Value>,
}

// ---------- protobuf ----------

fn pb_any(v: &AnyValue) -> Value {
    use any_value::Value as V;
    match &v.value {
        None => Value::Null,
        Some(V::StringValue(s)) => Value::String(s.clone()),
        Some(V::BoolValue(b)) => Value::Bool(*b),
        Some(V::IntValue(i)) => json!(i),
        Some(V::DoubleValue(d)) => json!(d),
        Some(V::ArrayValue(a)) => Value::Array(a.values.iter().map(pb_any).collect()),
        Some(V::KvlistValue(kv)) => Value::Object(pb_kvs(&kv.values)),
        Some(V::BytesValue(b)) => Value::String(hex::encode(b)),
        Some(V::StringValueStrindex(i)) => json!(i),
    }
}

fn pb_kvs(kvs: &[KeyValue]) -> Map<String, Value> {
    kvs.iter()
        .map(|kv| {
            (
                kv.key.clone(),
                kv.value.as_ref().map(pb_any).unwrap_or(Value::Null),
            )
        })
        .collect()
}

// ---------- JSON ----------

fn field<'a>(v: &'a Value, camel: &str, snake: &str) -> Option<&'a Value> {
    v.get(camel).or_else(|| v.get(snake))
}

fn json_u64(v: Option<&Value>) -> u64 {
    match v {
        Some(Value::String(s)) => s.parse().unwrap_or(0),
        Some(Value::Number(n)) => n
            .as_u64()
            .or_else(|| n.as_f64().map(|f| f as u64))
            .unwrap_or(0),
        _ => 0,
    }
}

fn json_str(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_string()
}

fn json_any(v: &Value) -> Value {
    if let Some(x) = field(v, "stringValue", "string_value") {
        return x.clone();
    }
    if let Some(x) = field(v, "boolValue", "bool_value") {
        return x.clone();
    }
    if let Some(x) = field(v, "intValue", "int_value") {
        return match x {
            Value::String(s) => s
                .parse::<i64>()
                .map(|i| json!(i))
                .unwrap_or_else(|_| x.clone()),
            _ => x.clone(),
        };
    }
    if let Some(x) = field(v, "doubleValue", "double_value") {
        return x.clone();
    }
    if let Some(x) = field(v, "arrayValue", "array_value") {
        let vals = x
            .get("values")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        return Value::Array(vals.iter().map(json_any).collect());
    }
    if let Some(x) = field(v, "kvlistValue", "kvlist_value") {
        return Value::Object(json_kvs(x.get("values")));
    }
    if let Some(x) = field(v, "bytesValue", "bytes_value") {
        return x.clone();
    }
    Value::Null
}

fn json_kvs(v: Option<&Value>) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some(Value::Array(items)) = v {
        for kv in items {
            let key = json_str(kv.get("key"));
            let val = kv.get("value").map(json_any).unwrap_or(Value::Null);
            m.insert(key, val);
        }
    }
    m
}

fn json_arr<'a>(v: &'a Value, camel: &str, snake: &str) -> &'a [Value] {
    field(v, camel, snake)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

// ---------- public API ----------

pub fn decode_logs(data: &[u8], is_json: bool) -> Result<Vec<RawLog>, String> {
    let mut out = Vec::new();
    if is_json {
        let root: Value = serde_json::from_slice(data).map_err(|e| format!("invalid JSON: {e}"))?;
        for rl in json_arr(&root, "resourceLogs", "resource_logs") {
            let resource = json_kvs(rl.get("resource").and_then(|r| r.get("attributes")));
            for sl in json_arr(rl, "scopeLogs", "scope_logs") {
                let scope = json_str(sl.get("scope").and_then(|s| s.get("name")));
                for r in json_arr(sl, "logRecords", "log_records") {
                    out.push(RawLog {
                        resource: resource.clone(),
                        scope: scope.clone(),
                        time_ns: json_u64(field(r, "timeUnixNano", "time_unix_nano")),
                        observed_ns: json_u64(field(
                            r,
                            "observedTimeUnixNano",
                            "observed_time_unix_nano",
                        )),
                        severity: json_str(field(r, "severityText", "severity_text")),
                        body: r.get("body").map(json_any).filter(|v| !v.is_null()),
                        attrs: json_kvs(r.get("attributes")),
                        event_name: json_str(field(r, "eventName", "event_name")),
                    });
                }
            }
        }
    } else {
        let req =
            ExportLogsServiceRequest::decode(data).map_err(|e| format!("invalid protobuf: {e}"))?;
        for rl in req.resource_logs {
            let resource = rl
                .resource
                .as_ref()
                .map(|r| pb_kvs(&r.attributes))
                .unwrap_or_default();
            for sl in rl.scope_logs {
                let scope = sl
                    .scope
                    .as_ref()
                    .map(|s| s.name.clone())
                    .unwrap_or_default();
                for r in sl.log_records {
                    out.push(RawLog {
                        resource: resource.clone(),
                        scope: scope.clone(),
                        time_ns: r.time_unix_nano,
                        observed_ns: r.observed_time_unix_nano,
                        severity: r.severity_text,
                        body: r.body.as_ref().map(pb_any).filter(|v| !v.is_null()),
                        attrs: pb_kvs(&r.attributes),
                        event_name: r.event_name,
                    });
                }
            }
        }
    }
    Ok(out)
}

pub fn decode_traces(data: &[u8], is_json: bool) -> Result<Vec<RawSpan>, String> {
    let mut out = Vec::new();
    if is_json {
        let root: Value = serde_json::from_slice(data).map_err(|e| format!("invalid JSON: {e}"))?;
        for rs in json_arr(&root, "resourceSpans", "resource_spans") {
            let resource = json_kvs(rs.get("resource").and_then(|r| r.get("attributes")));
            for ss in json_arr(rs, "scopeSpans", "scope_spans") {
                let scope = json_str(ss.get("scope").and_then(|s| s.get("name")));
                for s in json_arr(ss, "spans", "spans") {
                    let events = json_arr(s, "events", "events")
                        .iter()
                        .map(|e| {
                            json!({
                                "name": json_str(e.get("name")),
                                "time_ns": json_u64(field(e, "timeUnixNano", "time_unix_nano")),
                                "attrs": json_kvs(e.get("attributes")),
                            })
                        })
                        .collect();
                    out.push(RawSpan {
                        resource: resource.clone(),
                        scope: scope.clone(),
                        trace_id: json_str(field(s, "traceId", "trace_id")),
                        span_id: json_str(field(s, "spanId", "span_id")),
                        parent_span_id: json_str(field(s, "parentSpanId", "parent_span_id")),
                        name: json_str(s.get("name")),
                        kind: s.get("kind").and_then(Value::as_i64).unwrap_or(0),
                        start_ns: json_u64(field(s, "startTimeUnixNano", "start_time_unix_nano")),
                        end_ns: json_u64(field(s, "endTimeUnixNano", "end_time_unix_nano")),
                        attrs: json_kvs(s.get("attributes")),
                        events,
                        status: s.get("status").cloned(),
                    });
                }
            }
        }
    } else {
        let req = ExportTraceServiceRequest::decode(data)
            .map_err(|e| format!("invalid protobuf: {e}"))?;
        for rs in req.resource_spans {
            let resource = rs
                .resource
                .as_ref()
                .map(|r| pb_kvs(&r.attributes))
                .unwrap_or_default();
            for ss in rs.scope_spans {
                let scope = ss
                    .scope
                    .as_ref()
                    .map(|s| s.name.clone())
                    .unwrap_or_default();
                for s in ss.spans {
                    let events = s
                        .events
                        .iter()
                        .map(|e| json!({"name": e.name, "time_ns": e.time_unix_nano, "attrs": pb_kvs(&e.attributes)}))
                        .collect();
                    out.push(RawSpan {
                        resource: resource.clone(),
                        scope: scope.clone(),
                        trace_id: hex::encode(&s.trace_id),
                        span_id: hex::encode(&s.span_id),
                        parent_span_id: hex::encode(&s.parent_span_id),
                        name: s.name,
                        kind: s.kind as i64,
                        start_ns: s.start_time_unix_nano,
                        end_ns: s.end_time_unix_nano,
                        attrs: pb_kvs(&s.attributes),
                        events,
                        status: s
                            .status
                            .map(|st| json!({"code": st.code, "message": st.message})),
                    });
                }
            }
        }
    }
    Ok(out)
}

/// Metrics are accepted (so the exporter doesn't error) but not displayed; returns the
/// number of metric series received.
pub fn count_metrics(data: &[u8], is_json: bool) -> Result<usize, String> {
    if is_json {
        let root: Value = serde_json::from_slice(data).map_err(|e| format!("invalid JSON: {e}"))?;
        Ok(json_arr(&root, "resourceMetrics", "resource_metrics")
            .iter()
            .flat_map(|rm| json_arr(rm, "scopeMetrics", "scope_metrics"))
            .map(|sm| json_arr(sm, "metrics", "metrics").len())
            .sum())
    } else {
        let req = ExportMetricsServiceRequest::decode(data)
            .map_err(|e| format!("invalid protobuf: {e}"))?;
        Ok(req
            .resource_metrics
            .iter()
            .flat_map(|rm| &rm.scope_metrics)
            .map(|sm| sm.metrics.len())
            .sum())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry_proto::tonic::common::v1::{ArrayValue, InstrumentationScope, KeyValueList};
    use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
    use opentelemetry_proto::tonic::metrics::v1::{Metric, ResourceMetrics, ScopeMetrics};
    use opentelemetry_proto::tonic::resource::v1::Resource;
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span, Status, span};

    fn kv(key: &str, v: any_value::Value) -> KeyValue {
        KeyValue {
            key: key.into(),
            value: Some(AnyValue { value: Some(v) }),
            ..Default::default()
        }
    }

    fn s(v: &str) -> any_value::Value {
        any_value::Value::StringValue(v.into())
    }

    #[test]
    fn protobuf_logs_decode_every_value_type() {
        use any_value::Value as V;
        let req = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![kv("service.name", s("claude-code"))],
                    ..Default::default()
                }),
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "com.anthropic.claude_code.events".into(),
                        ..Default::default()
                    }),
                    log_records: vec![LogRecord {
                        time_unix_nano: 11,
                        observed_time_unix_nano: 12,
                        severity_text: "INFO".into(),
                        body: Some(AnyValue {
                            value: Some(s("claude_code.api_request")),
                        }),
                        event_name: "claude_code.api_request".into(),
                        attributes: vec![
                            kv("str", s("x")),
                            kv("bool", V::BoolValue(true)),
                            kv("int", V::IntValue(-3)),
                            kv("dbl", V::DoubleValue(1.5)),
                            kv(
                                "arr",
                                V::ArrayValue(ArrayValue {
                                    values: vec![AnyValue {
                                        value: Some(V::IntValue(1)),
                                    }],
                                }),
                            ),
                            kv(
                                "kv",
                                V::KvlistValue(KeyValueList {
                                    values: vec![kv("in", s("side"))],
                                }),
                            ),
                            kv("bytes", V::BytesValue(vec![0xab, 0x01])),
                            KeyValue {
                                key: "none".into(),
                                value: None,
                                ..Default::default()
                            },
                            KeyValue {
                                key: "empty".into(),
                                value: Some(AnyValue { value: None }),
                                ..Default::default()
                            },
                        ],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let logs = decode_logs(&req.encode_to_vec(), false).unwrap();
        assert_eq!(logs.len(), 1);
        let l = &logs[0];
        assert_eq!(l.resource["service.name"], "claude-code");
        assert_eq!(l.scope, "com.anthropic.claude_code.events");
        assert_eq!((l.time_ns, l.observed_ns), (11, 12));
        assert_eq!(l.severity, "INFO");
        assert_eq!(l.event_name, "claude_code.api_request");
        assert_eq!(l.body, Some(json!("claude_code.api_request")));
        let a = Value::Object(l.attrs.clone());
        assert_eq!(
            a,
            json!({"str": "x", "bool": true, "int": -3, "dbl": 1.5, "arr": [1], "kv": {"in": "side"},
                   "bytes": "ab01", "none": null, "empty": null})
        );
    }

    #[test]
    fn protobuf_log_without_resource_scope_or_body() {
        let req = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs {
                    log_records: vec![LogRecord::default()],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let logs = decode_logs(&req.encode_to_vec(), false).unwrap();
        assert!(logs[0].resource.is_empty());
        assert_eq!(logs[0].scope, "");
        assert!(logs[0].body.is_none());
    }

    #[test]
    fn json_logs_accept_camel_and_snake_case() {
        let camel = json!({"resourceLogs": [{
            "resource": {"attributes": [{"key": "session.id", "value": {"stringValue": "s1"}}]},
            "scopeLogs": [{"scope": {"name": "sc"}, "logRecords": [{
                "timeUnixNano": "1000000", "observedTimeUnixNano": 2000000, "severityText": "INFO",
                "eventName": "claude_code.tool_result",
                "body": {"stringValue": "claude_code.tool_result"},
                "attributes": [
                    {"key": "i", "value": {"intValue": "42"}},
                    {"key": "big", "value": {"intValue": "not-a-number"}},
                    {"key": "n", "value": {"intValue": 7}},
                    {"key": "b", "value": {"boolValue": false}},
                    {"key": "d", "value": {"doubleValue": 0.25}},
                    {"key": "a", "value": {"arrayValue": {"values": [{"stringValue": "x"}, {"boolValue": true}]}}},
                    {"key": "k", "value": {"kvlistValue": {"values": [{"key": "z", "value": {"intValue": "1"}}]}}},
                    {"key": "y", "value": {"bytesValue": "AAE="}},
                    {"key": "u", "value": {}},
                    {"key": "nv"},
                ],
            }]}],
        }]});
        let snake = json!({"resource_logs": [{
            "scope_logs": [{"log_records": [{"time_unix_nano": 5, "event_name": "x",
                "attributes": [{"key": "s", "value": {"string_value": "v"}}, {"key": "i", "value": {"int_value": 3}}],
                "body": {"kvlist_value": {"values": [{"key": "k", "value": {"string_value": "v"}}]}}}]}],
        }]});
        let c = decode_logs(camel.to_string().as_bytes(), true).unwrap();
        assert_eq!(c[0].resource["session.id"], "s1");
        assert_eq!(c[0].scope, "sc");
        assert_eq!((c[0].time_ns, c[0].observed_ns), (1_000_000, 2_000_000));
        assert_eq!(c[0].event_name, "claude_code.tool_result");
        assert_eq!(
            Value::Object(c[0].attrs.clone()),
            json!({"i": 42, "big": "not-a-number", "n": 7, "b": false, "d": 0.25, "a": ["x", true],
                   "k": {"z": 1}, "y": "AAE=", "u": null, "nv": null})
        );
        let s = decode_logs(snake.to_string().as_bytes(), true).unwrap();
        assert_eq!(s[0].time_ns, 5);
        assert_eq!(s[0].attrs["s"], "v");
        assert_eq!(s[0].attrs["i"], 3);
        assert_eq!(s[0].body, Some(json!({"k": "v"})));
    }

    #[test]
    fn json_numbers_in_odd_forms() {
        let j = json!({"resourceLogs": [{"scopeLogs": [{"logRecords": [
            {"timeUnixNano": 1.5e6},
            {"timeUnixNano": "garbage"},
            {"timeUnixNano": true},
        ]}]}]});
        let l = decode_logs(j.to_string().as_bytes(), true).unwrap();
        assert_eq!(
            l.iter().map(|r| r.time_ns).collect::<Vec<_>>(),
            vec![1_500_000, 0, 0]
        );
    }

    #[test]
    fn empty_and_invalid_payloads() {
        assert!(decode_logs(b"{}", true).unwrap().is_empty());
        assert!(decode_logs(b"", false).unwrap().is_empty());
        assert!(
            decode_logs(b"{", true)
                .unwrap_err()
                .starts_with("invalid JSON")
        );
        assert!(
            decode_logs(&[0xff, 0xff, 0xff], false)
                .unwrap_err()
                .starts_with("invalid protobuf")
        );
        assert!(
            decode_traces(b"[", true)
                .unwrap_err()
                .starts_with("invalid JSON")
        );
        assert!(
            decode_traces(&[0xff, 0xff], false)
                .unwrap_err()
                .starts_with("invalid protobuf")
        );
        assert!(
            count_metrics(b"nope", true)
                .unwrap_err()
                .starts_with("invalid JSON")
        );
        assert!(
            count_metrics(&[0xff, 0xff], false)
                .unwrap_err()
                .starts_with("invalid protobuf")
        );
    }

    #[test]
    fn protobuf_spans_hex_encode_ids_and_keep_status_and_events() {
        let req = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![kv("session.id", s("s"))],
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope {
                        name: "tr".into(),
                        ..Default::default()
                    }),
                    spans: vec![Span {
                        trace_id: vec![0x01; 16],
                        span_id: vec![0xab; 8],
                        parent_span_id: vec![],
                        name: "claude_code.tool".into(),
                        kind: 1,
                        start_time_unix_nano: 100,
                        end_time_unix_nano: 200,
                        attributes: vec![kv("tool_use_id", s("tu"))],
                        events: vec![span::Event {
                            name: "ev".into(),
                            time_unix_nano: 150,
                            attributes: vec![kv("x", s("y"))],
                            ..Default::default()
                        }],
                        status: Some(Status {
                            code: 2,
                            message: "boom".into(),
                        }),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let spans = decode_traces(&req.encode_to_vec(), false).unwrap();
        let sp = &spans[0];
        assert_eq!(sp.trace_id, "01".repeat(16));
        assert_eq!(sp.span_id, "ab".repeat(8));
        assert_eq!(sp.parent_span_id, "");
        assert_eq!(sp.scope, "tr");
        assert_eq!(sp.resource["session.id"], "s");
        assert_eq!((sp.kind, sp.start_ns, sp.end_ns), (1, 100, 200));
        assert_eq!(sp.attrs["tool_use_id"], "tu");
        assert_eq!(
            sp.events,
            vec![json!({"name": "ev", "time_ns": 150, "attrs": {"x": "y"}})]
        );
        assert_eq!(sp.status, Some(json!({"code": 2, "message": "boom"})));
    }

    #[test]
    fn protobuf_span_without_resource_scope_or_status() {
        let req = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                scope_spans: vec![ScopeSpans {
                    spans: vec![Span::default()],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let sp = &decode_traces(&req.encode_to_vec(), false).unwrap()[0];
        assert!(sp.resource.is_empty() && sp.scope.is_empty() && sp.status.is_none());
    }

    #[test]
    fn json_spans_in_both_cases() {
        let j = json!({"resourceSpans": [{
            "resource": {"attributes": [{"key": "session.id", "value": {"stringValue": "s"}}]},
            "scopeSpans": [{"scope": {"name": "sc"}, "spans": [{
                "traceId": "aa", "spanId": "bb", "parentSpanId": "cc", "name": "claude_code.llm_request",
                "kind": 3, "startTimeUnixNano": "10", "endTimeUnixNano": "20",
                "attributes": [{"key": "model", "value": {"stringValue": "m"}}],
                "events": [{"name": "e", "timeUnixNano": "15", "attributes": []}],
                "status": {"code": 1},
            }]}],
        }]});
        let sp = &decode_traces(j.to_string().as_bytes(), true).unwrap()[0];
        assert_eq!(
            (
                sp.trace_id.as_str(),
                sp.span_id.as_str(),
                sp.parent_span_id.as_str()
            ),
            ("aa", "bb", "cc")
        );
        assert_eq!((sp.kind, sp.start_ns, sp.end_ns), (3, 10, 20));
        assert_eq!(sp.attrs["model"], "m");
        assert_eq!(
            sp.events[0],
            json!({"name": "e", "time_ns": 15, "attrs": {}})
        );
        assert_eq!(sp.status, Some(json!({"code": 1})));

        let snake = json!({"resource_spans": [{"scope_spans": [{"spans": [
            {"trace_id": "t", "span_id": "s", "parent_span_id": "p", "start_time_unix_nano": 1, "end_time_unix_nano": 2}
        ]}]}]});
        let sp = &decode_traces(snake.to_string().as_bytes(), true).unwrap()[0];
        assert_eq!(
            (sp.trace_id.as_str(), sp.parent_span_id.as_str(), sp.end_ns),
            ("t", "p", 2)
        );
        assert_eq!(sp.kind, 0);
        assert!(sp.status.is_none());
    }

    #[test]
    fn metrics_are_counted_in_both_encodings() {
        let req = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                scope_metrics: vec![
                    ScopeMetrics {
                        metrics: vec![Metric::default(), Metric::default()],
                        ..Default::default()
                    },
                    ScopeMetrics {
                        metrics: vec![Metric::default()],
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
        };
        assert_eq!(count_metrics(&req.encode_to_vec(), false).unwrap(), 3);
        let j = json!({"resourceMetrics": [{"scopeMetrics": [{"metrics": [{}, {}]}]},
                                           {"scope_metrics": [{"metrics": [{}]}]}]});
        assert_eq!(count_metrics(j.to_string().as_bytes(), true).unwrap(), 3);
    }
}
