pub mod acp_proxy;
pub(crate) mod acp_session;
pub mod antigravity_cli;
pub mod antigravity_search;
pub mod backup;
pub mod entity_archive;
pub mod claude_cli;
pub(crate) mod cli_resolver;
pub mod codex_cli;
pub mod grok_cli;
pub mod fs;
pub mod legacy_retrieval;
pub mod local_cli_config;
pub mod project;
pub mod reader_window;
pub mod sag;
pub mod writing_wake_lock;

#[cfg(all(test, unix))]
mod cli_transport_tests;
