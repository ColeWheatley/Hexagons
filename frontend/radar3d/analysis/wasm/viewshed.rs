const EARTH_MEAN_RADIUS_METERS: f64 = 6_371_008.8;
const TWO_PI: f64 = core::f64::consts::TAU;
const SQRT1_2: f64 = core::f64::consts::FRAC_1_SQRT_2;

#[link(wasm_import_module = "env")]
extern "C" {
    fn should_cancel() -> i32;
    fn report_progress(progress: f64);
    fn hypot_cells(east: f64, south: f64) -> f64;
}

#[repr(C)]
struct Stats {
    candidates: u32,
    evaluated: u32,
    minimum_visible: u32,
    nominal_visible: u32,
    maximum_visible: u32,
    enforced_nominal: u32,
    enforced_maximum: u32,
    azimuth_bins: u32,
    radial_bins: u32,
}

#[inline(always)]
fn at(ptr: *const u8, offset: usize) -> *mut u8 {
    unsafe { ptr.add(offset) as *mut u8 }
}

/// Run the radial viewshed trace. Returns 0 on success, nonzero error codes:
/// 1–4 = invalid arguments, 5 = cancelled, 6 = invalid uncertainty.
#[no_mangle]
pub extern "C" fn viewshed_run(
    elev_ptr: *const f32,
    unc_ptr: *const f32,
    width: u32,
    height: u32,
    obs_col: u32,
    obs_row: u32,
    pixel_size: f64,
    max_range: f64,
    obs_height: f64,
    scalar_unc: f64,
    obs_height_unc: f64,
    earth_factor: f64,
    bins: u32,
    tol: f64,
    scratch: *mut u8,
) -> u32 {
    if width == 0 || height == 0 {
        return 1;
    }
    if obs_col >= width || obs_row >= height {
        return 2;
    }
    if bins < 8 || bins > 131072 {
        return 3;
    }
    let cell_count = (width as usize) * (height as usize);
    let max_radius_cells = (max_range / pixel_size).ceil() as u32;
    let radial_bin_count = max_radius_cells as usize + 1;

    // Scratch layout (bytes).
    let off_next_cell = 0usize;
    let off_radial_heads = off_next_cell + 4 * cell_count;
    let off_horizons = (off_radial_heads + 4 * radial_bin_count + 7) & !7usize;
    let off_masks = off_horizons + 24 * (bins as usize);
    let off_slant = off_masks + ((3 * cell_count + 3) & !3usize);
    let off_stats = off_slant + 4 * cell_count;

    unsafe {
        let next_cell = at(scratch, off_next_cell) as *mut i32;
        let radial_heads = at(scratch, off_radial_heads) as *mut i32;
        let worst_horizon = at(scratch, off_horizons) as *mut f64;
        let nominal_horizon = (worst_horizon as *mut f64).add(bins as usize);
        let best_horizon = nominal_horizon.add(bins as usize);
        let min_mask = at(scratch, off_masks);
        let nom_mask = min_mask.add(cell_count);
        let max_mask = nom_mask.add(cell_count);
        let slant = at(scratch, off_slant) as *mut f32;

        for i in 0..cell_count {
            *next_cell.add(i) = -1;
        }
        for i in 0..radial_bin_count {
            *radial_heads.add(i) = -1;
        }
        for i in 0..(bins as usize) {
            *worst_horizon.add(i) = f64::NEG_INFINITY;
            *nominal_horizon.add(i) = f64::NEG_INFINITY;
            *best_horizon.add(i) = f64::NEG_INFINITY;
        }
        for i in 0..cell_count {
            *min_mask.add(i) = 0;
            *nom_mask.add(i) = 0;
            *max_mask.add(i) = 0;
            *slant.add(i) = f32::INFINITY;
        }

        let observer_index = (obs_row as usize) * (width as usize) + (obs_col as usize);
        let observer_ground = *elev_ptr.add(observer_index);
        if !observer_ground.is_finite() {
            return 4;
        }
        let observer_ground_unc = if unc_ptr.is_null() {
            scalar_unc
        } else {
            *unc_ptr.add(observer_index) as f64
        };
        if !observer_ground_unc.is_finite() || observer_ground_unc < 0.0 {
            return 6;
        }
        let observer_nominal = observer_ground as f64 + obs_height;
        let observer_minimum = observer_ground as f64 - observer_ground_unc + obs_height - obs_height_unc;
        let observer_maximum = observer_ground as f64 + observer_ground_unc + obs_height + obs_height_unc;

        let effective_radius = if earth_factor > 0.0 {
            EARTH_MEAN_RADIUS_METERS * earth_factor
        } else {
            f64::INFINITY
        };

        // --- Candidate build -------------------------------------------------
        let min_col = if obs_col > max_radius_cells { obs_col - max_radius_cells } else { 0 };
        let max_col = {
            let v = obs_col + max_radius_cells;
            if v > width - 1 { width - 1 } else { v }
        };
        let min_row = if obs_row > max_radius_cells { obs_row - max_radius_cells } else { 0 };
        let max_row = {
            let v = obs_row + max_radius_cells;
            if v > height - 1 { height - 1 } else { v }
        };

        let mut candidate_count: u32 = 0;
        let width_u = width as usize;
        let max_radius_cells_i = max_radius_cells as usize;
        for row in min_row..=max_row {
            let delta_row = row as i64 - obs_row as i64;
            for col in min_col..=max_col {
                let delta_col = col as i64 - obs_col as i64;
                if delta_col == 0 && delta_row == 0 {
                    continue;
                }
                let mut distance_cells = ((delta_col * delta_col + delta_row * delta_row) as f64).sqrt();
                // On exact integer radii, the JS Math.hypot rounding determines
                // which radial bin, and sometimes which side of the horizon, owns the cell.
                if distance_cells.fract() == 0.0 {
                    distance_cells = hypot_cells(delta_col as f64, delta_row as f64);
                }
                let horizontal_distance = distance_cells * pixel_size;
                if horizontal_distance > max_range {
                    continue;
                }
                let index = row as usize * width_u + col as usize;
                if !(*elev_ptr.add(index)).is_finite() {
                    continue;
                }
                if !unc_ptr.is_null() {
                    let uncertainty = *unc_ptr.add(index);
                    if !uncertainty.is_finite() || uncertainty < 0.0 {
                        return 6;
                    }
                }
                let radial_bin = {
                    let f = distance_cells.floor() as usize;
                    if f > max_radius_cells_i { max_radius_cells_i } else { f }
                };
                *next_cell.add(index) = *radial_heads.add(radial_bin);
                *radial_heads.add(radial_bin) = index as i32;
                candidate_count += 1;
            }
            if should_cancel() != 0 {
                return 5;
            }
        }

        let bin_angular_width = TWO_PI / (bins as f64);
        *min_mask.add(observer_index) = 1;
        *nom_mask.add(observer_index) = 1;
        *max_mask.add(observer_index) = 1;
        *slant.add(observer_index) = 0.0;

        let mut evaluated: u32 = 0;
        let mut minimum_visible: u32 = 1;
        let mut nominal_visible: u32 = 1;
        let mut maximum_visible: u32 = 1;
        let mut enforced_nominal: u32 = 0;
        let mut enforced_maximum: u32 = 0;

        // Angles for one cell; mirrors JS anglesForCell.
        macro_rules! cell_angles {
            ($index:expr) => {{
                let idx = $index as usize;
                let row = idx / width_u;
                let col = idx - row * width_u;
                let dc = col as i64 - obs_col as i64;
                let dr = row as i64 - obs_row as i64;
                let horizontal_distance = ((dc * dc + dr * dr) as f64).sqrt() * pixel_size;
                let curvature_drop = if effective_radius.is_finite() {
                    horizontal_distance * horizontal_distance / (2.0 * effective_radius)
                } else {
                    0.0
                };
                let ground = *elev_ptr.add(idx) as f64 - curvature_drop;
                let unc = if unc_ptr.is_null() {
                    scalar_unc
                } else {
                    *unc_ptr.add(idx) as f64
                };
                let target_minimum = ground - unc;
                let target_maximum = ground + unc;
                let mut bearing = f64::atan2(dc as f64, -(dr as f64));
                if bearing < 0.0 {
                    bearing += TWO_PI;
                }
                let target_definite = f64::atan2(target_minimum - observer_maximum, horizontal_distance);
                let target_nominal = f64::atan2(ground - observer_nominal, horizontal_distance);
                let target_possible = f64::atan2(target_maximum - observer_minimum, horizontal_distance);
                let nominal_vertical_difference = ground - observer_nominal;
                (
                    bearing,
                    horizontal_distance,
                    target_definite,
                    target_nominal,
                    target_possible,
                    nominal_vertical_difference,
                )
            }};
        }

        let bins_u = bins as usize;
        for radial_bin in 0..radial_bin_count {
            // Evaluate pass.
            let mut index = *radial_heads.add(radial_bin);
            while index != -1 {
                let idx = index as usize;
                let (bearing, horizontal_distance, target_definite, target_nominal, target_possible, nominal_vertical_difference) =
                    cell_angles!(idx);
                let center_bin = {
                    let b = (bearing / bin_angular_width).floor() as usize;
                    if b > bins_u - 1 { bins_u - 1 } else { b }
                };
                let raw_minimum = target_definite + tol >= *worst_horizon.add(center_bin);
                let raw_nominal = target_nominal + tol >= *nominal_horizon.add(center_bin);
                let raw_maximum = target_possible + tol >= *best_horizon.add(center_bin);
                let nominal = raw_nominal || raw_minimum;
                let maximum = raw_maximum || nominal;
                if !raw_nominal && raw_minimum {
                    enforced_nominal += 1;
                }
                if !raw_maximum && nominal {
                    enforced_maximum += 1;
                }
                if raw_minimum {
                    *min_mask.add(idx) = 1;
                    minimum_visible += 1;
                }
                if nominal {
                    *nom_mask.add(idx) = 1;
                    nominal_visible += 1;
                }
                if maximum {
                    *max_mask.add(idx) = 1;
                    maximum_visible += 1;
                }
                *slant.add(idx) = (horizontal_distance * horizontal_distance
                    + nominal_vertical_difference * nominal_vertical_difference)
                    .sqrt() as f32;
                evaluated += 1;
                index = *next_cell.add(idx);
            }

            // Horizon splat pass.
            index = *radial_heads.add(radial_bin);
            while index != -1 {
                let idx = index as usize;
                let (bearing, horizontal_distance, target_definite, target_nominal, target_possible, _) =
                    cell_angles!(idx);
                let center_bin = {
                    let b = (bearing / bin_angular_width).floor() as usize;
                    if b > bins_u - 1 { bins_u - 1 } else { b }
                };
                let half_angular_footprint = f64::atan2(
                    pixel_size * SQRT1_2,
                    (pixel_size * 0.5).max(horizontal_distance),
                );
                let bin_radius = {
                    let r = (half_angular_footprint / bin_angular_width).ceil() as i64;
                    if r < 1 { 1 } else { r }
                };
                let mut offset = -bin_radius;
                while offset <= bin_radius {
                    let bin = ((center_bin as i64 + offset + bins as i64) % bins as i64) as usize;
                    if target_possible > *worst_horizon.add(bin) {
                        *worst_horizon.add(bin) = target_possible;
                    }
                    if target_nominal > *nominal_horizon.add(bin) {
                        *nominal_horizon.add(bin) = target_nominal;
                    }
                    if target_definite > *best_horizon.add(bin) {
                        *best_horizon.add(bin) = target_definite;
                    }
                    offset += 1;
                }
                index = *next_cell.add(idx);
            }
            let progress = if radial_bin_count <= 1 {
                1.0
            } else {
                radial_bin as f64 / (radial_bin_count - 1) as f64
            };
            report_progress(progress);
            if should_cancel() != 0 {
                return 5;
            }
        }

        let stats = at(scratch, off_stats) as *mut Stats;
        (*stats).candidates = candidate_count;
        (*stats).evaluated = evaluated;
        (*stats).minimum_visible = minimum_visible;
        (*stats).nominal_visible = nominal_visible;
        (*stats).maximum_visible = maximum_visible;
        (*stats).enforced_nominal = enforced_nominal;
        (*stats).enforced_maximum = enforced_maximum;
        (*stats).azimuth_bins = bins;
        (*stats).radial_bins = radial_bin_count as u32;
    }
    0
}
