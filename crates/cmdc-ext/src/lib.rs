//! Self-contained extension layer for Command Code Desktop.
//!
//! - [`mcp`]: Model Context Protocol stdio client plus config discovery and a
//!   process-reusing tool registry.
//! - [`skills`]: `SKILL.md` discovery, catalog and lookup.
//! - [`plugins`]: plugin manifests, commands, templates and agent files.
//! - [`hooks`]: lifecycle hook configuration and execution.
//!
//! The crate has no runtime dependency on Node.js or Python and reads
//! configuration only from the paths documented on each module's functions.

pub mod hooks;
pub mod mcp;
pub mod plugins;
pub mod skills;

mod frontmatter;
mod util;
