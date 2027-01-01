//! Playweft FD3/FD4 `--remote-debugging-pipe` CDP multiplexer (`docs/03`).

pub mod framing;
pub mod mux;
pub mod pipe;

pub use framing::{
    EnvelopeClass, FramingError, MAX_CDP_FRAME_BYTES, NulFrameSplitter, classify_envelope,
};
pub use mux::{
    CdpBrowserMux, ContextLeaseOptions, FulfilledBody, InputAction, KeyDescriptor,
    MAIN_WORLD_RAF_TRACKER, PageEventRecord, RouteDecision,
};
pub use pipe::{CdpError, CdpEvent, CdpPipeTransport, resolve_headless_shell_binary};
