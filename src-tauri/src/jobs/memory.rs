use super::lock;
use crate::{
    inputs::Source,
    model::{ApiError, AppResult, Compression, Resize, Rules},
};
use std::{
    sync::{Condvar, Mutex},
    time::Duration,
};

const MIB: u64 = 1 << 20;
/// The largest reservation one image may hold while it runs alone: the
/// 512 MiB work budget minus the preview LRU cache (`preview::CACHE_LIMIT`,
/// 32 MiB), which is held outside this budget.
pub(super) const SINGLE_LIMIT: u64 = 480 * MIB;
/// The shared limit bounds how much work runs concurrently. It follows the
/// available physical memory, but never drops below a few small images.
pub(super) fn limit_for_available(available: u64) -> u64 {
    (available / 4)
        .saturating_sub(32 * MIB)
        .clamp(128 * MIB, SINGLE_LIMIT)
}

fn system_limit() -> u64 {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut status = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if unsafe { GlobalMemoryStatusEx(&mut status) }.is_ok() {
            return limit_for_available(status.ullAvailPhys);
        }
    }
    limit_for_available(u64::MAX)
}

struct Capacity {
    limit: u64,
    used: u64,
    /// Reservations above `limit` waiting for every other permit to return.
    /// While any wait, new work is not admitted, so they cannot starve.
    exclusive_waiters: usize,
}
pub(crate) struct Budget {
    capacity: Mutex<Capacity>,
    wake: Condvar,
    probe: fn() -> u64,
    single: u64,
}
pub(crate) struct Permit<'a> {
    budget: &'a Budget,
    bytes: u64,
}
impl Budget {
    pub(crate) fn new() -> Self {
        Self::with_probe(system_limit)
    }
    pub(crate) fn with_probe(probe: fn() -> u64) -> Self {
        Self::with_limits(probe, SINGLE_LIMIT)
    }
    /// `probe` yields the shared limit; `single` caps one reservation that
    /// runs alone. Only work above `single` fails with `memoryLimit`.
    pub(crate) fn with_limits(probe: fn() -> u64, single: u64) -> Self {
        Self {
            capacity: Mutex::new(Capacity {
                limit: probe(),
                used: 0,
                exclusive_waiters: 0,
            }),
            wake: Condvar::new(),
            probe,
            single,
        }
    }
    #[cfg(test)]
    pub(super) fn exclusive_waiters(&self) -> usize {
        lock(&self.capacity).exclusive_waiters
    }
    /// Stands in for an exclusive waiter that has not yet woken up.
    #[cfg(test)]
    pub(super) fn set_exclusive_waiters(&self, waiters: usize) {
        lock(&self.capacity).exclusive_waiters = waiters;
        self.wake.notify_all();
    }
    fn refresh_if_idle(&self, capacity: &mut Capacity, bytes: u64) {
        if capacity.used == 0 && bytes > capacity.limit {
            capacity.limit = (self.probe)();
        }
    }
    /// Blocks until `bytes` fit. Work above the shared limit but within the
    /// single-image limit waits until it can run alone, so one large photo
    /// still completes when little memory is available.
    pub(crate) fn reserve(&self, bytes: u64, cancel: impl Fn() -> bool) -> AppResult<Permit<'_>> {
        let mut capacity = lock(&self.capacity);
        let mut queued = false;
        let result = loop {
            if cancel() {
                break Err(ApiError::new("canceled", "변환을 취소했습니다."));
            }
            self.refresh_if_idle(&mut capacity, bytes);
            if bytes > self.single.max(capacity.limit) {
                break Err(ApiError::new(
                    "memoryLimit",
                    "이미지 처리에 필요한 메모리가 한도를 초과합니다.",
                ));
            }
            if !queued && bytes > capacity.limit {
                queued = true;
                capacity.exclusive_waiters += 1;
            }
            // Only exclusive waiters may take the budget while any wait, even
            // when it is momentarily idle, so a stream of small work cannot
            // keep a large photo from running. Each waiter is admitted once
            // the budget drains (notified on drop, or within 75ms).
            let fits = bytes <= capacity.limit.saturating_sub(capacity.used);
            if (queued || capacity.exclusive_waiters == 0) && (capacity.used == 0 || fits) {
                capacity.used += bytes;
                break Ok(Permit {
                    budget: self,
                    bytes,
                });
            }
            capacity = self
                .wake
                .wait_timeout(capacity, Duration::from_millis(75))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        };
        if queued {
            capacity.exclusive_waiters -= 1;
            drop(capacity);
            self.wake.notify_all();
        }
        result
    }
    /// Lets waiting reservations notice a cancellation immediately.
    pub(super) fn wake_waiters(&self) {
        // Taking the lock first closes the gap between a waiter's cancel check
        // and its wait, in which a notification would be lost.
        drop(lock(&self.capacity));
        self.wake.notify_all();
    }
    /// Never waits and never runs work alone above the shared limit.
    pub(crate) fn try_reserve(&self, bytes: u64) -> Option<Permit<'_>> {
        let mut capacity = self.capacity.try_lock().ok()?;
        self.refresh_if_idle(&mut capacity, bytes);
        if capacity.exclusive_waiters > 0 || bytes > capacity.limit.saturating_sub(capacity.used) {
            return None;
        }
        capacity.used += bytes;
        Some(Permit {
            budget: self,
            bytes,
        })
    }
}
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        lock(&self.budget.capacity).used -= self.bytes;
        self.budget.wake.notify_all();
    }
}

type Size = (u32, u32);

fn pixels((w, h): Size) -> u64 {
    u64::from(w) * u64::from(h)
}

// Resampling promotes to linear u16 and releases its input before filtering.
// Equal dimensions, including 100%, reuse the decoded raster.
fn resample_peak(from: Size, to: Size, channels: u64, pixel_bytes: u64, alpha: bool) -> u64 {
    if from == to {
        return pixels(from) * pixel_bytes;
    }
    let src_pixels = pixels(from);
    let dst_pixels = pixels(to);
    let linear_bpp = 2 * channels;
    // FIR's separable convolution uses a single intermediate. Orientation
    // can swap the processing axes relative to the displayed dimensions.
    let intermediate = if from.0 != to.0 && from.1 != to.1 {
        (u64::from(from.0) * u64::from(to.1)).max(u64::from(to.0) * u64::from(from.1))
    } else {
        0
    };
    let premultiplied = if alpha { src_pixels } else { 0 };
    ((src_pixels + dst_pixels + intermediate + premultiplied) * linear_bpp)
        .max(src_pixels.max(dst_pixels) * (pixel_bytes + linear_bpp))
}

pub(crate) fn cost(src: &Source, out: Size, rules: Option<&Rules>) -> u64 {
    let item = &src.item;
    if pixels((item.width, item.height)) > 110_000_000
        || item.bytes > 96 * MIB
        || pixels(out) > 50_000_000
    {
        return u64::MAX;
    }
    // Without rules the work is a thumbnail, which may decode a reduced JPEG.
    let mut peak = render_peak(src, out, rules, rules.is_none());
    // A quality estimate may decode and resize a 768px sample even for Keep.
    if out.0.max(out.1) > 768
        && rules.is_some_and(|r| {
            !matches!(r.compression, Compression::Target { .. })
                && !matches!(r.resize, Resize::Crop { .. } | Resize::Pad { .. })
        })
        && let Ok(sample) =
            crate::pipeline::dimensions(out.0, out.1, &Resize::LongEdge { pixels: 768 }, true)
    {
        peak = peak.max(render_peak(src, sample, rules, true));
    }
    // The decoder can clone the compressed input. Metadata, ICC tables and
    // small codec buffers share the fixed allowance across all operations.
    peak + item.bytes * 2 + 32 * MIB
}

fn render_peak(src: &Source, out: Size, rules: Option<&Rules>, preview: bool) -> u64 {
    let item = &src.item;
    let output = pixels(out);
    let original = (item.width, item.height);
    let crop = rules.is_some_and(|r| matches!(r.resize, Resize::Crop { .. }));
    // The scaled decoder cannot color-convert CMYK/YCCK. The fallback
    // allocates a full-size raster, including for thumbnails and estimates.
    let scaled = (item.format == "jpeg" && src.jpeg_channels != 4)
        .then(|| crate::pipeline::reduced_jpeg_size(original, out, crop, preview))
        .flatten();
    let decoded_size = scaled.unwrap_or(original);
    let channels = if item.has_alpha || src.jpeg_channels == 4 {
        4
    } else {
        3
    };
    // Queue headers do not retain PNG bit depth; allow 16-bit samples for PNG.
    let pixel_bytes = channels * if item.format == "png" { 2 } else { 1 };
    let decoded = pixels(decoded_size) * pixel_bytes;
    let decode_peak = if scaled.is_some() {
        // The reduced IDCT worker holds MCU rows; progressive scans also
        // retain full-frame coefficients, independent of the output dimensions.
        decoded
            + pixels(decoded_size) * u64::from(src.jpeg_channels)
            + src.jpeg_coefficient_bytes * (1 + u64::from(src.jpeg_progressive))
    } else {
        decoded + u64::from(src.jpeg_progressive) * src.jpeg_coefficient_bytes
    };

    let format = match rules.map(|r| r.format.as_str()) {
        Some("source") => item.format.as_str(),
        Some(format) => format,
        None => "png", // thumbnail
    };

    let inner = rules
        .and_then(|r| match r.resize {
            Resize::Pad { .. } => crate::pipeline::dimensions(
                original.0,
                original.1,
                &Resize::Fit {
                    width: out.0,
                    height: out.1,
                },
                r.prevent_upscale,
            )
            .ok(),
            _ => None,
        })
        .unwrap_or(out);
    let padded = inner != out;
    let output_alpha = item.has_alpha || padded;
    let output_channels = if padded { 4 } else { channels };
    let output_bpp = output_channels * if item.format == "png" { 2 } else { 1 };
    let mut filter_peak = resample_peak(decoded_size, inner, channels, pixel_bytes, item.has_alpha);
    if padded {
        filter_peak =
            filter_peak.max(output * output_bpp + pixels(inner) * (pixel_bytes + output_bpp));
    }
    if let Some(r) = rules
        && matches!(
            r.compression,
            Compression::Target {
                allow_shrink: true,
                ..
            }
        )
        && matches!(
            r.resize,
            Resize::Width { .. }
                | Resize::Height { .. }
                | Resize::Percent { .. }
                | Resize::Fit { .. }
                | Resize::LongEdge { .. }
        )
        && format != "png"
    {
        // The target search can retry with an 85% raster. Later passes are smaller.
        let shrink = |v: u32| ((f64::from(v) * 0.85).round() as u32).max(1);
        filter_peak = filter_peak.max(resample_peak(
            out,
            (shrink(out.0), shrink(out.1)),
            output_channels,
            output_bpp,
            output_alpha,
        ));
    }

    // Besides the live image, budget encoded candidates and codec work planes.
    // Libwebp imports RGBA into its own picture and uses YUV/token scratch.
    let codec_bpp = match format {
        "webp" => 12,
        "jpeg" if output_alpha => 11, // RGBA conversion and RGB background composite
        _ => 4,
    };
    let retained_candidate = match rules.map(|r| &r.compression) {
        Some(Compression::Target { max_bytes, .. }) => (*max_bytes).min(output * 4),
        _ => 0,
    };
    let encode_peak = output * (output_bpp + codec_bpp) + retained_candidate;
    decode_peak.max(filter_peak).max(encode_peak)
}
