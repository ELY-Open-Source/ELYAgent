//! In-memory PATH scan cache and persisted per-model ACP catalog cache, both with single-flight deduplication.

use crate::lock;

mod catalog;
mod scan;
#[cfg(test)]
mod props;
#[cfg(test)]
mod tests;

pub use catalog::{CachedCatalog, CatalogCache, Opening};
pub(crate) use catalog::level_key;
pub use scan::ScanCache;
