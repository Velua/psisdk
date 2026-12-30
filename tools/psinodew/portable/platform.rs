use std::io::{Error, ErrorKind, Result};
pub trait FileExt {
    fn read_exact_at(&self, _: &mut [u8], _: u64) -> Result<()> {
        Err(ErrorKind::Unsupported.into())
    }
    fn write_all_at(&self, _: &[u8], _: u64) -> Result<()> {
        Err(ErrorKind::Unsupported.into())
    }
    fn read_at(&self, _: &mut [u8], _: u64) -> Result<usize> {
        Err(Error::from(ErrorKind::Unsupported))
    }
}
impl FileExt for std::fs::File {}
pub mod time {
    pub use std::time::*;
    #[link(wasm_import_module = "clock")]
    extern "C" {
        fn monotonic_ms() -> f64;
        fn unix_ms() -> f64;
    }

    #[derive(Debug, Copy, Clone, Eq, PartialEq, Ord, PartialOrd)]
    pub struct Instant(Duration);
    impl Instant {
        pub fn now() -> Self {
            Self(Duration::from_secs_f64(unsafe { monotonic_ms() } / 1000.0))
        }
        pub fn elapsed(&self) -> Duration {
            Self::now() - *self
        }
        pub fn duration_since(&self, t: Self) -> Duration {
            *self - t
        }
        pub fn saturating_duration_since(&self, t: Self) -> Duration {
            *self - t
        }
        pub fn checked_duration_since(&self, t: Self) -> Option<Duration> {
            self.0.checked_sub(t.0)
        }
        pub fn checked_add(&self, d: Duration) -> Option<Self> {
            self.0.checked_add(d).map(Self)
        }
        pub fn checked_sub(&self, d: Duration) -> Option<Self> {
            self.0.checked_sub(d).map(Self)
        }
    }
    impl std::ops::Sub for Instant {
        type Output = Duration;
        fn sub(self, rhs: Self) -> Duration {
            self.0.saturating_sub(rhs.0)
        }
    }
    impl std::ops::Sub<Duration> for Instant {
        type Output = Self;
        fn sub(self, rhs: Duration) -> Self {
            Self(self.0 - rhs)
        }
    }
    impl std::ops::Add<Duration> for Instant {
        type Output = Self;
        fn add(self, rhs: Duration) -> Self {
            Self(self.0 + rhs)
        }
    }
    pub fn wall() -> SystemTime {
        UNIX_EPOCH + Duration::from_secs_f64(unsafe { unix_ms() } / 1000.0)
    }
}
