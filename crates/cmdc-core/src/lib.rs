//! Command Code Desktop — core logic crate.
//!
//! Pure, GUI-free domain logic ported from the original JavaScript app and
//! verified against recorded cases (see `tests/recorded.rs`).

pub mod artifacts;
pub mod audit;
pub mod capabilities;
pub mod checkpoints;
pub mod context;
pub mod context_snapshot;
pub mod jsutil;
pub mod memory;
pub mod memory_index;
pub mod review;
pub mod scheduler;
pub mod secrets;
pub mod sessions;
pub mod snapshots;
pub mod staging;
pub mod store;
pub mod subagents;
pub mod task_store;
pub mod tasks;
pub mod usage;
pub mod workflows;
pub mod working_memory;
pub mod workspace;
