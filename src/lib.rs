//! What the two programs of this package share: the inspector (`src/main.rs`), which receives and
//! shows the telemetry, and session-compare (`src/compare/main.rs`), which puts stored sessions side
//! by side. The library is internal: it has no stable interface.

pub mod action;
pub mod bodies;
pub mod codex;
pub mod data_dir;
pub mod digest;
pub mod effects;
pub mod explain;
pub mod model;
pub mod otlp;
pub mod provenance;
pub mod proxy;
pub mod rules;
pub mod shell;
pub mod store;
pub mod web;

#[cfg(test)]
mod test_util;
