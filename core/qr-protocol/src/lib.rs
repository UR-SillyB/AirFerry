//! # qr-protocol
//!
//! Compression and QR matrix rendering for AirFerry.
//!
//! ## Modules
//! - [`compress`] — Zstd / Xz compression algorithms.
//! - [`qr_render`] — Render byte frames to QR module matrices via `fast_qr`.

#![forbid(unsafe_code)]

pub mod af_grid;
pub mod compress;
mod qr_plan;
pub mod qr_render;

/// Errors produced by this crate.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("compression error: {0}")]
    Compress(String),
    #[error("buffer too short: need {need}, have {have}")]
    BufferTooShort { need: usize, have: usize },
}

pub(crate) type Result<T> = core::result::Result<T, Error>;

/// Optical carrier is independent of AF2 identity and packet generation.
/// Keep the numeric ABI stable for JNI and WASM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CodeMode {
    Qr = 0,
    AfGrid = 1,
}

impl CodeMode {
    /// Older hosts and unrecognised values use standard QR.
    pub fn from_host(mode: u8) -> Self {
        if mode == Self::AfGrid as u8 { Self::AfGrid } else { Self::Qr }
    }

    pub fn encode_into(self, data: &[u8], out: &mut [u8]) -> Result<usize> {
        match self {
            Self::Qr => qr_render::encode_into(data, out),
            Self::AfGrid => af_grid::encode_into(data, out),
        }
    }

    pub fn encode_append_packed(self, data: &[u8], out: &mut Vec<u8>) -> Result<usize> {
        match self {
            Self::Qr => qr_render::encode_append_packed(data, out),
            Self::AfGrid => af_grid::encode_append_packed(data, out),
        }
    }
}

pub const SENDER_PROFILES_JSON: &str = include_str!("../profiles.json");
