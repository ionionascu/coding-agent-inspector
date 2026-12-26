//! What a model call would cost at its provider's list prices, for a call whose agent logged no
//! cost: Codex logs none, and the proxy sees tokens, not prices. The prices are in
//! rules/prices.toml. An estimate is never mixed with a cost that was logged, never made without
//! logged tokens, and names what it had to assume. The page, the details and a question's evidence
//! all take it from here.

use crate::ask::number;
use crate::capture::Digest;
use coding_agent_inspector::model::Event;
use coding_agent_inspector::proxy::{self, convert};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::LazyLock;

/// A file that does not load fails `the_built_in_prices_load`.
static PRICES: LazyLock<Prices> = LazyLock::new(|| {
    toml::from_str(include_str!("../../rules/prices.toml")).expect("the built-in prices load")
});

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Prices {
    /// The day the prices were compared with their sources.
    checked: String,
    anthropic: Provider,
    openai: Provider,
    #[cfg_attr(not(test), allow(dead_code))] // read by the examples' test
    examples: Vec<Example>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Provider {
    #[cfg_attr(not(test), allow(dead_code))] // for whoever edits the file
    source: String,
    billed_refusals: Option<Vec<String>>,
    models: BTreeMap<String, Model>,
}

/// USD per million tokens (the keys are explained in the file).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Model {
    input: f64,
    cache_read: f64,
    cache_write: Option<f64>,
    cache_write_long: Option<f64>,
    output: f64,
    long: Option<Long>,
    #[serde(default)]
    faster: BTreeMap<String, f64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Long {
    over: u64,
    input: f64,
    output: f64,
}

#[cfg_attr(not(test), allow(dead_code))] // read by the examples' test
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Example {
    what: String,
    model: String,
    tier: Option<String>,
    #[serde(default)]
    input: u64,
    #[serde(default)]
    cache_read: u64,
    #[serde(default)]
    cache_write: u64,
    cache_write_long: Option<u64>,
    #[serde(default)]
    output: u64,
    usd: f64,
}

/// What a response body says of how its call is billed, beside the tokens its events hold.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Billed {
    speed: Option<String>,
    tier: Option<String>,
    region: Option<String>,
    /// Cache writes kept for the longer time.
    long_writes: Option<u64>,
    /// A step of the call that is billed and that the tokens of its usage leave out, by the kind
    /// `usage.iterations` gives it: a compaction, an advisor's answer, an attempt of another model.
    beside: Option<String>,
    /// The tokens are the sum of several messages (between a server's own tool calls).
    summed: bool,
}

impl Billed {
    /// `body`: a response as it was sent, in its own API's format.
    pub fn of(body: &Value) -> Billed {
        let stream = convert::events(body);
        let parts = stream.as_deref().unwrap_or(std::slice::from_ref(body));
        let mut b = Billed::default();
        for part in parts {
            // A stream reports at its start and again at its end: the last word counts.
            let of = ["message", "response"].iter().find_map(|k| part.get(k));
            let of = of.unwrap_or(part);
            let Some(usage) = of.get("usage").or_else(|| part.get("usage")) else {
                continue;
            };
            let said = |v: &Value, k: &str| v.get(k)?.as_str().map(str::to_string);
            let count = |p: &str| usage.pointer(p).and_then(Value::as_u64);
            // "auto" is what was asked for: OpenAI names the tier it used once the response ends.
            let tier = said(usage, "service_tier").or_else(|| said(of, "service_tier"));
            b.tier = tier.filter(|t| t != "auto").or(b.tier);
            b.speed = said(usage, "speed").or(b.speed);
            b.region = said(usage, "inference_geo").or(b.region);
            b.long_writes = count("/cache_creation/ephemeral_1h_input_tokens")
                .or_else(|| {
                    count("/input_tokens_details/cache_write_tokens_details/ttl_12h_tokens")
                })
                .or(b.long_writes);
            let steps = usage.get("iterations").and_then(Value::as_array);
            let mut kinds = steps
                .into_iter()
                .flatten()
                .map(|i| i["type"].as_str().unwrap_or("unnamed"));
            b.summed |= kinds.clone().filter(|k| *k == "message").count() > 1;
            b.beside = kinds
                .find(|k| *k != "message")
                .map(str::to_string)
                .or(b.beside);
        }
        b
    }

    /// The other record of the same call fills in what this one leaves out.
    fn or(self, o: &Billed) -> Billed {
        Billed {
            speed: self.speed.or_else(|| o.speed.clone()),
            tier: self.tier.or_else(|| o.tier.clone()),
            region: self.region.or_else(|| o.region.clone()),
            long_writes: self.long_writes.or(o.long_writes),
            beside: self.beside.or_else(|| o.beside.clone()),
            summed: self.summed || o.summed,
        }
    }
}

/// Token counts as events hold them: input apart from what was read from the cache. OpenAI's still
/// holds what was written to it.
#[derive(Clone, Copy, Debug, Default)]
struct Tokens {
    input: u64,
    read: u64,
    written: u64,
    output: u64,
}

impl Tokens {
    /// From the end of a call, else its response body's summary, else its span: the order in which
    /// the page reads them (`v.tokens` in assets/index.html).
    fn of(e: &Event) -> Option<(u8, Tokens)> {
        let n = |k: &str| number(e, k).and_then(|v| v.as_u64());
        let logged = |k: [&str; 4]| {
            let [input, read, written, output] = k.map(n);
            (input.is_some() || output.is_some()).then(|| Tokens {
                input: input.unwrap_or(0),
                read: read.unwrap_or(0),
                written: written.unwrap_or(0),
                output: output.unwrap_or(0),
            })
        };
        const OWN: [&str; 4] = [
            "input_tokens",
            "cache_read_tokens",
            "cache_creation_tokens",
            "output_tokens",
        ];
        match e.name.as_str() {
            // Telemetry's counts go before the proxy's, as in the page.
            "api_request" => logged(OWN).map(|t| (u8::from(proxy::is_proxy(e)), t)),
            "codex.sse_event" => logged([
                "input_token_count",
                "cached_token_count",
                "cache_write_token_count",
                "output_token_count",
            ])
            .map(|t| {
                let input = t.input.saturating_sub(t.read);
                (0, Tokens { input, ..t })
            }),
            "api_response_body" => {
                let u = e.summary.as_ref()?.get("usage")?;
                let n = |k: &str| u.get(k).and_then(Value::as_u64);
                let (input, output) = (n("input_tokens"), n("output_tokens"));
                (input.is_some() || output.is_some()).then(|| {
                    let t = Tokens {
                        input: input.unwrap_or(0),
                        read: n("cache_read_input_tokens").unwrap_or(0),
                        written: n("cache_creation_input_tokens").unwrap_or(0),
                        output: output.unwrap_or(0),
                    };
                    (2, t)
                })
            }
            "claude_code.llm_request" => logged(OWN).map(|t| (3, t)),
            _ => None,
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Priced {
    Estimate {
        usd: f64,
        assumes: Vec<&'static str>,
    },
    /// Its tokens are known, and not what they cost: why.
    Not(String),
}

impl Priced {
    /// As the page gets it.
    pub fn json(&self) -> Value {
        match self {
            Priced::Estimate { usd, assumes } => json!({"usd": usd, "assumes": assumes}),
            Priced::Not(why) => json!({"why": why}),
        }
    }
}

/// The day the prices were last compared with their sources.
pub fn checked() -> &'static str {
    &PRICES.checked
}

const STANDARD: [&str; 5] = ["standard", "default", "normal", "global", "not_available"];

/// The list price of a model, by its name or a dated one, and whether OpenAI made it.
/// (assets/proxy.js tells an alias and its dated model alike: `sameModel`.)
fn find(model: &str) -> Option<(&'static Model, bool)> {
    static DATED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(-(latest|20\d{6}|20\d\d-\d\d-\d\d))?(\[[^\]]*\])?$").expect("a valid pattern")
    });
    let base = DATED.replace(model, "");
    let of = |p: &'static Provider| p.models.get(model).or_else(|| p.models.get(&*base));
    of(&PRICES.anthropic)
        .map(|m| (m, false))
        .or_else(|| of(&PRICES.openai).map(|m| (m, true)))
}

/// What a call costs at list prices. `events`: all its events, with what their bodies say. None
/// when its cost was logged, or no tokens were. `resent`: the same request was sent again, and that
/// one's cost was logged.
pub fn estimate<'a>(
    events: impl Iterator<Item = (&'a Event, Option<&'a Digest>)> + Clone,
    resent: bool,
) -> Option<Priced> {
    let logged = |e: &Event| ["cost_usd", "usage.estimated_usd"].map(|k| number(e, k).is_some());
    if events.clone().any(|(e, _)| logged(e).contains(&true)) {
        return None;
    }
    let (_, tokens, end) = events
        .clone()
        .filter_map(|(e, _)| Tokens::of(e).map(|(rank, t)| (rank, t, e)))
        .min_by_key(|(rank, ..)| *rank)?;
    // Claude Code adds what its failed attempts cost to the retry's (retriedCalls in assets/graph.js).
    if resent {
        let why = "its cost may already be in the logged one of the same request sent again";
        return Some(Priced::Not(why.into()));
    }
    let said = |e: &'a Event, k: &str| e.attrs.get(k).and_then(Value::as_str);
    let Some(model) =
        said(end, "model").or_else(|| events.clone().find_map(|(e, _)| said(e, "model")))
    else {
        return Some(Priced::Not("its model was not logged".into()));
    };
    let billed = events
        .clone()
        .filter_map(|(_, d)| Some(&d?.billed))
        .fold(Billed::default(), Billed::or);
    // Claude Code logs the speed itself.
    let billed = billed.or(&Billed {
        speed: said(end, "speed").map(str::to_string),
        ..Billed::default()
    });
    let refused = events.clone().filter_map(|(_, d)| d).find_map(|d| {
        (d.stop_reason.as_deref() == Some("refusal")).then(|| {
            let of = d.stop_details.as_ref().and_then(|s| s.get("category"));
            of.and_then(Value::as_str).unwrap_or("")
        })
    });
    // A response that broke off counts what had arrived.
    let early = events.clone().any(|(e, _)| {
        said(e, "request_status").is_some()
            || said(e, "inspector.ending").is_some_and(|x| x != "complete")
    });
    Some(price(model, tokens, &billed, refused, early))
}

fn price(model: &str, t: Tokens, billed: &Billed, refused: Option<&str>, early: bool) -> Priced {
    let Some((m, openai)) = find(model) else {
        return Priced::Not(format!("no list price for {model}"));
    };
    match billed.beside.as_deref() {
        Some("fallback_message") => {
            return Priced::Not("another model answered, and each attempt is billed apart".into());
        }
        Some(kind) => {
            return Priced::Not(format!(
                "its tokens leave out a step billed apart (\"{kind}\")"
            ));
        }
        None => {}
    }
    if let Some(r) = billed.region.as_deref().filter(|r| !STANDARD.contains(r)) {
        return Priced::Not(format!("no list price for the region \"{r}\""));
    }
    let free = |billed: &Vec<String>| refused.is_some_and(|c| !billed.iter().any(|b| b == c));
    let provider = if openai {
        &PRICES.openai
    } else {
        &PRICES.anthropic
    };
    if t.output == 0 && provider.billed_refusals.as_ref().is_some_and(free) {
        return Priced::Estimate {
            usd: 0.0,
            assumes: vec!["that a refusal before any output is not billed"],
        };
    }
    let mut assumes = vec![];
    let mut rate = 1.0;
    for name in [&billed.speed, &billed.tier].into_iter().flatten() {
        let name = match name.as_str() {
            n if STANDARD.contains(&n) => continue,
            "priority" if openai => "fast",
            n => n,
        };
        match m.faster.get(name) {
            Some(x) => rate *= x,
            None => {
                return Priced::Not(format!("no list price for {model} at the tier \"{name}\""));
            }
        }
    }
    if billed.speed.is_none() && billed.tier.is_none() {
        assumes.push("the standard service tier");
    }
    let input = if openai {
        t.input.saturating_sub(t.written)
    } else {
        t.input
    };
    let write = m.cache_write.unwrap_or(m.input);
    let write_long = m.cache_write_long.unwrap_or(write);
    let long_writes = billed.long_writes.unwrap_or(0).min(t.written);
    if billed.long_writes.is_none() && t.written > 0 && write_long > write {
        assumes.push("cache writes of the shorter, cheaper kind");
    }
    if early {
        assumes.push("only the output counted before it ended early");
    }
    let long = m
        .long
        .as_ref()
        .filter(|l| input + t.read + t.written > l.over);
    if long.is_some() && billed.summed {
        return Priced::Not(
            "its tokens are the sum of several steps, so whether the price of a long prompt applies is not known".into(),
        );
    }
    let (up_in, up_out) = long.map_or((1.0, 1.0), |l| (l.input, l.output));
    let sum = |list: &[(u64, f64)]| list.iter().map(|(n, usd)| *n as f64 * usd).sum::<f64>();
    let given = sum(&[
        (input, m.input),
        (t.read, m.cache_read),
        (t.written - long_writes, write),
        (long_writes, write_long),
    ]);
    let usd = (given * up_in + sum(&[(t.output, m.output)]) * up_out) * rate / 1e6;
    Priced::Estimate { usd, assumes }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coding_agent_inspector::digest;

    fn event(name: &str, attrs: Value) -> Event {
        serde_json::from_value(
            json!({"kind": "log", "name": name, "ts_ms": 1, "session_id": "s", "received_ms": 1,
            "attrs": attrs, "resource": {}}),
        )
        .unwrap()
    }
    fn relayed(name: &str, mut attrs: Value) -> Event {
        attrs["inspector.source"] = "proxy".into();
        event(name, attrs)
    }
    fn response(body: Value) -> Digest {
        Digest {
            billed: Billed::of(&body),
            said: digest::Digest::of_response(&body, 1_000),
            ..Digest::default()
        }
    }
    fn of(events: &[(&Event, Option<&Digest>)]) -> Option<Priced> {
        estimate(events.iter().copied(), false)
    }
    /// The estimate, rounded to a millionth of a dollar, with what it assumes.
    fn usd(p: Option<Priced>) -> (f64, Vec<&'static str>) {
        match p {
            Some(Priced::Estimate { usd, assumes }) => ((usd * 1e6).round() / 1e6, assumes),
            other => panic!("no estimate: {other:?}"),
        }
    }
    fn why(p: Option<Priced>) -> String {
        match p {
            Some(Priced::Not(why)) => why,
            other => panic!("not refused: {other:?}"),
        }
    }

    #[test]
    fn the_built_in_prices_load() {
        assert!(chrono::NaiveDate::parse_from_str(checked(), "%Y-%m-%d").is_ok());
        for p in [&PRICES.anthropic, &PRICES.openai] {
            assert!(p.source.starts_with("https://"));
            for (name, m) in &p.models {
                let writes = [m.cache_write, m.cache_write_long].map(|w| w.unwrap_or(m.input));
                assert!(0.0 < m.cache_read && m.cache_read < m.input, "{name}");
                assert!(m.input <= writes[0] && writes[0] <= writes[1], "{name}");
                assert!(writes[1] < m.output, "{name}");
                assert!(
                    std::ptr::eq(find(name).unwrap().0, m),
                    "{name} is listed twice, or under a dated name"
                );
            }
        }
    }

    #[test]
    fn every_example_costs_what_it_says() {
        for x in &PRICES.examples {
            let openai = find(&x.model).unwrap_or_else(|| panic!("{}", x.what)).1;
            let t = Tokens {
                input: x.input - if openai { x.cache_read } else { 0 },
                read: x.cache_read,
                written: x.cache_write,
                output: x.output,
            };
            let billed = Billed {
                tier: x.tier.clone(),
                long_writes: x.cache_write_long,
                ..Billed::default()
            };
            let Priced::Estimate { usd, .. } = price(&x.model, t, &billed, None, false) else {
                panic!("{}: no estimate", x.what);
            };
            assert!(
                (usd - x.usd).abs() < 1e-9,
                "{}: {usd}, not {}",
                x.what,
                x.usd
            );
        }
    }

    #[test]
    fn a_codex_call_is_priced_from_its_telemetry() {
        let sent = event("codex.websocket_request", json!({"model": "gpt-6.3-astra"}));
        let end = json!({"model": "gpt-6.3-astra", "event.kind": "response.completed", "input_token_count": "100000",
            "cached_token_count": 90_000, "output_token_count": "1000"});
        let done = event("codex.sse_event", end.clone());
        // 10,000 at $8, 90,000 at $0.40 and 1,000 at $40 a million.
        let want = (0.156, vec!["the standard service tier"]);
        assert_eq!(usd(of(&[(&sent, None), (&done, None)])), want);
        // The proxy's record of the same call tells the tier. Its tokens don't count twice.
        let body = response(json!({"service_tier": "priority", "usage": {"input_tokens": 1}}));
        let (resp, too) = (
            relayed("api_response_body", json!({})),
            relayed(
                "api_request",
                json!({"model": "gpt-6.3-astra", "input_tokens": 9, "output_tokens": 9, "inspector.ending": "complete"}),
            ),
        );
        for events in [
            [(&done, None), (&resp, Some(&body)), (&too, None)],
            [(&too, None), (&resp, Some(&body)), (&done, None)],
        ] {
            assert_eq!(usd(of(&events)), (0.312, vec![]));
        }
        // A cost it logs stands, and a call without tokens has none.
        let mut paid = end;
        paid["usage.estimated_usd"] = "0.5".into();
        assert_eq!(of(&[(&event("codex.sse_event", paid), None)]), None);
        assert_eq!(of(&[(&sent, None)]), None);
        assert_eq!(of(&[]), None);
    }

    #[test]
    fn a_call_the_proxy_recorded_is_priced_as_its_response_says() {
        let end = |more: Value| {
            let mut a = json!({"model": "claude-opus-5-6", "input_tokens": 1_000, "cache_read_tokens": 100_000,
                "cache_creation_tokens": 10_000, "output_tokens": 1_000, "inspector.ending": "complete"});
            a.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            relayed("api_request", a)
        };
        let resp = relayed("api_response_body", json!({}));
        let with = |usage: Value| {
            let d = response(json!({"usage": usage}));
            of(&[(&resp, Some(&d)), (&end(json!({})), None)])
        };
        // 0.004 + 0.02 + 0.02, and the writes: $5 a million, $8 for those kept an hour.
        let hour = json!({"service_tier": "standard", "speed": "standard", "inference_geo": "global",
            "cache_creation": {"ephemeral_1h_input_tokens": 10_000, "ephemeral_5m_input_tokens": 0}});
        assert_eq!(usd(with(hour.clone())), (0.124, vec![]));
        // Without its body, what is not known is assumed, and said.
        let least = [
            "the standard service tier",
            "cache writes of the shorter, cheaper kind",
        ];
        assert_eq!(usd(of(&[(&end(json!({})), None)])), (0.094, least.to_vec()));
        let cut = end(json!({"inspector.ending": "cut_off", "request_status": "failed"}));
        let (cost, assumes) = usd(of(&[(&cut, None)]));
        assert_eq!(
            (cost, assumes.last()),
            (
                0.094,
                Some(&"only the output counted before it ended early")
            )
        );
        // What has a price of its own that is not listed gets no estimate.
        let other = |k: &str, v: Value| {
            let mut u = hour.clone();
            u[k] = v;
            with(u)
        };
        assert_eq!(usd(other("speed", "fast".into())), (0.248, vec![]));
        assert!(why(other("service_tier", "priority".into())).contains("at the tier \"priority\""));
        assert!(why(other("inference_geo", "us".into())).contains("region \"us\""));
        let steps = |kinds: &[&str]| {
            let list: Vec<Value> = kinds.iter().map(|k| json!({"type": k})).collect();
            other("iterations", list.into())
        };
        assert!(why(steps(&["message", "fallback_message"])).contains("another model answered"));
        // Billed, and not in the tokens logged.
        for kind in ["compaction", "advisor_message"] {
            let said = why(steps(&["message", kind, "message"]));
            assert!(said.contains(&format!("\"{kind}\"")), "{said}");
        }
        assert!(why(other("iterations", json!([{}]))).contains("unnamed"));
        // The tokens logged are the sum of all its messages.
        for messages in [&["message"][..], &["message", "message"]] {
            assert_eq!(usd(steps(messages)).0, 0.124);
        }
        let unknown = end(json!({"model": "codex-auto-review"}));
        assert_eq!(
            why(of(&[(&unknown, None)])),
            "no list price for codex-auto-review"
        );
        let unnamed = end(json!({"model": null}));
        assert_eq!(why(of(&[(&unnamed, None)])), "its model was not logged");
    }

    #[test]
    fn a_sum_of_several_messages_does_not_tell_how_long_a_prompt_was() {
        let priced = |input: u64, steps: usize| {
            let steps = vec![json!({"type": "message"}); steps];
            let d = response(json!({"usage": {"service_tier": "standard", "iterations": steps}}));
            let end = json!({"model": "claude-haiku-5-5", "input_tokens": input});
            let (resp, end) = (
                relayed("api_response_body", json!({})),
                relayed("api_request", end),
            );
            of(&[(&resp, Some(&d)), (&end, None)])
        };
        assert_eq!(usd(priced(120_000, 1)).0, 0.06);
        assert_eq!(usd(priced(100_000, 2)).0, 0.01, "each was short");
        assert!(why(priced(120_000, 2)).contains("long prompt"));
    }

    #[test]
    fn a_refusal_before_any_output_costs_what_its_category_does() {
        let of = |category: Value, output: u64| {
            let d = response(
                json!({"stop_reason": "refusal", "stop_details": {"category": category},
                "usage": {"service_tier": "standard"}}),
            );
            let end = relayed(
                "api_request",
                json!({"model": "claude-opus-5-6", "input_tokens": 1_000, "output_tokens": output}),
            );
            let resp = relayed("api_response_body", json!({}));
            usd(of(&[(&resp, Some(&d)), (&end, None)]))
        };
        let free = (0.0, vec!["that a refusal before any output is not billed"]);
        assert_eq!(of("cyber".into(), 0), free);
        assert_eq!(of(Value::Null, 0), free);
        assert_eq!(of("bio".into(), 0), (0.004, vec![]));
        assert_eq!(of("cyber".into(), 100), (0.006, vec![]), "refused partway");
    }

    #[test]
    fn tokens_are_read_from_the_end_else_the_response_else_the_span() {
        let mut resp = event("api_response_body", json!({"model": "claude-opus-5-6"}));
        resp.summary = Some(
            json!({"usage": {"input_tokens": 1_000, "cache_read_input_tokens": 10_000, "cache_creation_input_tokens": 0, "output_tokens": 0}}),
        );
        let span = event(
            "claude_code.llm_request",
            json!({"model": "claude-opus-5-6", "speed": "fast", "input_tokens": 2_000, "output_tokens": "0"}),
        );
        assert_eq!(usd(of(&[(&span, None), (&resp, None)])).0, 0.006);
        assert_eq!(
            usd(of(&[(&span, None)])),
            (0.016, vec![]),
            "it logs its speed"
        );
        let end = event(
            "api_request",
            json!({"model": "claude-opus-5-6", "input_tokens": 3_000}),
        );
        assert_eq!(
            usd(of(&[(&span, None), (&resp, None), (&end, None)])).0,
            0.012
        );
        resp.summary = Some(json!({"usage": {}}));
        assert_eq!(of(&[(&resp, None)]), None);
    }

    #[test]
    fn how_a_call_is_billed_is_read_from_every_format() {
        let sse = |evs: &[Value]| -> Value {
            evs.iter()
                .map(|e| format!("event: x\ndata: {e}\n\n"))
                .collect::<String>()
                .into()
        };
        // The end of a stream repeats only some of what its start said.
        let claude = Billed::of(&sse(&[
            json!({"type": "message_start", "message": {"usage": {"service_tier": "standard", "inference_geo": "us",
                "cache_creation": {"ephemeral_1h_input_tokens": 5}}}}),
            json!({"type": "content_block_delta", "delta": {"text": "service_tier"}}),
            json!({"type": "message_delta", "usage": {"output_tokens": 3, "speed": "fast"}}),
        ]));
        let some = |s: &str| Some(s.to_string());
        assert_eq!(
            claude,
            Billed {
                speed: some("fast"),
                tier: some("standard"),
                region: some("us"),
                long_writes: Some(5),
                ..Billed::default()
            }
        );
        // OpenAI names the tier beside the usage, first the one asked for. Over a WebSocket, a list.
        let created = json!({"type": "response.created", "response": {"service_tier": "auto", "usage": null}});
        let done = |tier: &str| {
            json!({"type": "response.completed", "response": {"service_tier": tier, "usage": {"input_tokens": 9,
            "input_tokens_details": {"cache_write_tokens_details": {"ttl_30m_tokens": 1, "ttl_12h_tokens": 2}}}}})
        };
        let want = |tier| Billed {
            tier,
            long_writes: Some(2),
            ..Billed::default()
        };
        assert_eq!(
            Billed::of(&sse(&[created.clone(), done("flex")])),
            want(some("flex"))
        );
        assert_eq!(Billed::of(&json!([created, done("auto")])), want(None));
        let chat = json!({"choices": [], "service_tier": "default", "usage": {"prompt_tokens": 1}});
        assert_eq!(Billed::of(&sse(&[chat])).tier, some("default"));
        assert_eq!(Billed::of(&"cut sho".into()), Billed::default());
        assert_eq!(Billed::of(&Value::Null), Billed::default());
    }

    #[test]
    fn a_dated_name_is_its_model_and_another_providers_is_not() {
        let same = |a, b| std::ptr::eq(find(a).unwrap().0, find(b).unwrap().0);
        assert!(same("claude-haiku-4-5-20251001", "claude-haiku-4-5"));
        assert!(same("claude-opus-5-6[1m]", "claude-opus-5-6"));
        assert!(same("gpt-5.4-2026-03-05", "gpt-5.4"));
        for other in [
            "anthropic/claude-opus-5.6",
            "us.anthropic.claude-opus-5-6-v1:0",
            "claude-opus-5-60",
            "gpt-6.3",
            "",
        ] {
            assert!(find(other).is_none(), "{other}");
        }
    }
}
