//! Command Code Desktop — agent runtime crate: providers, tools, approvals,
//! the agent loop and multi-agent orchestrators. GUI-free so it can be tested
//! headlessly.

pub mod agent;
pub mod orchestrate;
pub mod provider;
pub mod tools;

pub use agent::{run_agent, AgentEvent, AgentOutcome, AgentRun};
pub use orchestrate::{run_orchestration, OrchestrationConfig, OrchestrationKind, ProviderFactory};
pub use provider::{
    anthropic_key, cc_api_key, google_key, provider_for_model, provider_status, ChatMessage,
    ChatRequest, ChatResponse, CommandCodeProvider, Provider, StubProvider, DEFAULT_MODEL,
};
pub use tools::{ApprovalRequest, Approver, AutoApprover, Decision, DenyApprover};
