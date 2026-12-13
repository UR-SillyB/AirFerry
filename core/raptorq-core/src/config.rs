use crate::Result;

/// Default per-symbol (== per-QR-payload) size: 1024 bytes.
///
/// Chosen to keep the full frame (header + payload + footer) well within the
/// Version-40 / Error-Correction-L capacity of 2953 bytes, which keeps QR
/// module density low and dramatically improves scan reliability.
pub const DEFAULT_SYMBOL_SIZE: u32 = 1024;

/// Smallest payload accepted by AirFerry. Keeping the payload at least 64
/// bytes and 8-byte aligned makes the public size exactly match RaptorQ's OTI
/// symbol size.
pub const MIN_SYMBOL_SIZE: u32 = 64;
/// Largest aligned payload for which `payload + PayloadId` still fits the
/// upstream `u16` MTU.
pub const MAX_SYMBOL_SIZE: u32 = 65_528;

/// RaptorQ MTU includes the 4-byte `PayloadId` header the underlying crate
/// prepends to every packet. Our public symbol size is the *payload* size, so
/// the internal MTU = symbol_size + 4.
const PAYLOAD_ID_SIZE: u16 = 4;

/// Codec configuration.
///
/// `symbol_size` is the size of a single RaptorQ symbol in bytes and is also
/// the size of every QR frame payload (see `qr-protocol`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct Config {
    symbol_size: u32,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            symbol_size: DEFAULT_SYMBOL_SIZE,
        }
    }
}

impl Config {
    pub fn new(symbol_size: u32) -> Result<Self> {
        if !(MIN_SYMBOL_SIZE..=MAX_SYMBOL_SIZE).contains(&symbol_size)
            || !symbol_size.is_multiple_of(8)
        {
            return Err(crate::Error::InvalidSymbolSize);
        }
        Ok(Self { symbol_size })
    }

    #[inline]
    pub fn symbol_size(self) -> u32 {
        self.symbol_size
    }

    /// MTU as expected by `raptorq::Encoder::with_defaults` (payload + PayloadId).
    #[inline]
    pub(crate) fn mtu(self) -> Result<u16> {
        self.symbol_size
            .checked_add(u32::from(PAYLOAD_ID_SIZE))
            .and_then(|v| u16::try_from(v).ok())
            .ok_or(crate::Error::InvalidSymbolSize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_1024() {
        assert_eq!(Config::default().symbol_size(), 1024);
    }

    #[test]
    fn rejects_zero_symbol_size() {
        assert!(Config::new(0).is_err());
    }

    #[test]
    fn rejects_huge_symbol_size() {
        assert!(Config::new(0x1_0000).is_err());
        assert!(Config::new(1024).is_ok());
    }

    #[test]
    fn rejects_unaligned_and_overflowing_sizes() {
        assert!(Config::new(63).is_err());
        assert!(Config::new(65).is_err());
        assert!(Config::new(1900).is_err());
        assert!(Config::new(MAX_SYMBOL_SIZE).is_ok());
        assert!(Config::new(MAX_SYMBOL_SIZE + 1).is_err());
    }
}
