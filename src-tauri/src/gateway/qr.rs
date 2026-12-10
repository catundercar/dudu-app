//! Pure-Rust ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1–10,
//! GF(256) Reed-Solomon ECC Levels M & L, all 8 masks with penalty scoring)
//! and crisp Unicode half-block terminal renderer (`█`, `▀`, `▄`, `' '`).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QrEcLevel {
    L,
    M,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QrMatrix {
    pub version: usize,
    pub size: usize,
    pub ec_level: QrEcLevel,
    pub mask: u8,
    pub modules: Vec<Vec<bool>>,
}

#[derive(Debug, Clone, Copy)]
struct VersionBlockSpec {
    ec_codewords_per_block: usize,
    g1_blocks: usize,
    g1_data_codewords: usize,
    g2_blocks: usize,
    g2_data_codewords: usize,
}

impl VersionBlockSpec {
    const fn total_data_codewords(self) -> usize {
        self.g1_blocks * self.g1_data_codewords + self.g2_blocks * self.g2_data_codewords
    }
}

// ISO/IEC 18004 Table 9 — Versions 1..=10 block structure (index 0 unused).
const EC_SPECS_M: [VersionBlockSpec; 11] = [
    VersionBlockSpec { ec_codewords_per_block: 0, g1_blocks: 0, g1_data_codewords: 0, g2_blocks: 0, g2_data_codewords: 0 },
    VersionBlockSpec { ec_codewords_per_block: 10, g1_blocks: 1, g1_data_codewords: 16, g2_blocks: 0, g2_data_codewords: 0 }, // V1
    VersionBlockSpec { ec_codewords_per_block: 16, g1_blocks: 1, g1_data_codewords: 28, g2_blocks: 0, g2_data_codewords: 0 }, // V2
    VersionBlockSpec { ec_codewords_per_block: 26, g1_blocks: 1, g1_data_codewords: 44, g2_blocks: 0, g2_data_codewords: 0 }, // V3
    VersionBlockSpec { ec_codewords_per_block: 18, g1_blocks: 2, g1_data_codewords: 32, g2_blocks: 0, g2_data_codewords: 0 }, // V4
    VersionBlockSpec { ec_codewords_per_block: 24, g1_blocks: 2, g1_data_codewords: 43, g2_blocks: 0, g2_data_codewords: 0 }, // V5
    VersionBlockSpec { ec_codewords_per_block: 16, g1_blocks: 4, g1_data_codewords: 27, g2_blocks: 0, g2_data_codewords: 0 }, // V6
    VersionBlockSpec { ec_codewords_per_block: 18, g1_blocks: 4, g1_data_codewords: 31, g2_blocks: 0, g2_data_codewords: 0 }, // V7
    VersionBlockSpec { ec_codewords_per_block: 22, g1_blocks: 2, g1_data_codewords: 38, g2_blocks: 2, g2_data_codewords: 39 }, // V8
    VersionBlockSpec { ec_codewords_per_block: 22, g1_blocks: 3, g1_data_codewords: 36, g2_blocks: 2, g2_data_codewords: 37 }, // V9
    VersionBlockSpec { ec_codewords_per_block: 26, g1_blocks: 4, g1_data_codewords: 43, g2_blocks: 1, g2_data_codewords: 44 }, // V10
];

const EC_SPECS_L: [VersionBlockSpec; 11] = [
    VersionBlockSpec { ec_codewords_per_block: 0, g1_blocks: 0, g1_data_codewords: 0, g2_blocks: 0, g2_data_codewords: 0 },
    VersionBlockSpec { ec_codewords_per_block: 7, g1_blocks: 1, g1_data_codewords: 19, g2_blocks: 0, g2_data_codewords: 0 },  // V1
    VersionBlockSpec { ec_codewords_per_block: 10, g1_blocks: 1, g1_data_codewords: 34, g2_blocks: 0, g2_data_codewords: 0 }, // V2
    VersionBlockSpec { ec_codewords_per_block: 15, g1_blocks: 1, g1_data_codewords: 55, g2_blocks: 0, g2_data_codewords: 0 }, // V3
    VersionBlockSpec { ec_codewords_per_block: 20, g1_blocks: 1, g1_data_codewords: 80, g2_blocks: 0, g2_data_codewords: 0 }, // V4
    VersionBlockSpec { ec_codewords_per_block: 26, g1_blocks: 1, g1_data_codewords: 108, g2_blocks: 0, g2_data_codewords: 0 }, // V5
    VersionBlockSpec { ec_codewords_per_block: 18, g1_blocks: 2, g1_data_codewords: 68, g2_blocks: 0, g2_data_codewords: 0 }, // V6
    VersionBlockSpec { ec_codewords_per_block: 20, g1_blocks: 2, g1_data_codewords: 78, g2_blocks: 0, g2_data_codewords: 0 }, // V7
    VersionBlockSpec { ec_codewords_per_block: 24, g1_blocks: 2, g1_data_codewords: 97, g2_blocks: 0, g2_data_codewords: 0 }, // V8
    VersionBlockSpec { ec_codewords_per_block: 30, g1_blocks: 2, g1_data_codewords: 116, g2_blocks: 0, g2_data_codewords: 0 }, // V9
    VersionBlockSpec { ec_codewords_per_block: 18, g1_blocks: 2, g1_data_codewords: 68, g2_blocks: 2, g2_data_codewords: 69 }, // V10
];

fn spec_for(ec_level: QrEcLevel, version: usize) -> VersionBlockSpec {
    match ec_level {
        QrEcLevel::M => EC_SPECS_M[version],
        QrEcLevel::L => EC_SPECS_L[version],
    }
}

fn alignment_centers(version: usize) -> &'static [usize] {
    match version {
        2 => &[6, 18],
        3 => &[6, 22],
        4 => &[6, 26],
        5 => &[6, 30],
        6 => &[6, 34],
        7 => &[6, 22, 38],
        8 => &[6, 24, 42],
        9 => &[6, 26, 46],
        10 => &[6, 28, 50],
        _ => &[],
    }
}

struct GfTables {
    exp: [u8; 512],
    log: [u8; 256],
}

fn gf_tables() -> GfTables {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut val: u16 = 1;
    for i in 0..255 {
        exp[i] = val as u8;
        exp[i + 255] = val as u8;
        log[val as usize] = i as u8;
        val <<= 1;
        if (val & 0x100) != 0 {
            val ^= 0x11d;
        }
    }
    GfTables { exp, log }
}

fn gf_mul(gf: &GfTables, a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        return 0;
    }
    let idx = (gf.log[a as usize] as usize) + (gf.log[b as usize] as usize);
    gf.exp[idx]
}

fn rs_generator_poly(gf: &GfTables, degree: usize) -> Vec<u8> {
    let mut poly = vec![1u8];
    for i in 0..degree {
        let mut next = vec![0u8; poly.len() + 1];
        let factor = gf.exp[i];
        for (j, &coeff) in poly.iter().enumerate() {
            next[j] ^= coeff;
            next[j + 1] ^= gf_mul(gf, coeff, factor);
        }
        poly = next;
    }
    poly
}

fn rs_compute_remainder(gf: &GfTables, data: &[u8], ec_len: usize) -> Vec<u8> {
    let gen = rs_generator_poly(gf, ec_len);
    let mut rem = vec![0u8; ec_len];
    for &byte in data {
        let lead = byte ^ rem[0];
        rem.copy_within(1..ec_len, 0);
        rem[ec_len - 1] = 0;
        if lead != 0 {
            for j in 0..ec_len {
                rem[j] ^= gf_mul(gf, gen[j + 1], lead);
            }
        }
    }
    rem
}

const fn byte_mode_count_bits(version: usize) -> usize {
    if version <= 9 {
        8
    } else {
        16
    }
}

fn choose_version_and_ec(byte_len: usize, preferred: QrEcLevel) -> Result<(usize, QrEcLevel), String> {
    let candidates: &[QrEcLevel] = match preferred {
        QrEcLevel::M => &[QrEcLevel::M, QrEcLevel::L],
        QrEcLevel::L => &[QrEcLevel::L],
    };
    for &ec in candidates {
        for version in 1..=10 {
            let spec = spec_for(ec, version);
            let capacity_bits = spec.total_data_codewords() * 8;
            let needed_bits = 4 + byte_mode_count_bits(version) + byte_len * 8;
            if needed_bits <= capacity_bits {
                return Ok((version, ec));
            }
        }
    }
    Err(format!(
        "QR payload too long for Versions 1–10 ({} UTF-8 bytes; max 271)",
        byte_len
    ))
}

fn build_data_codewords(bytes: &[u8], version: usize, spec: VersionBlockSpec) -> Vec<u8> {
    let target_codewords = spec.total_data_codewords();
    let target_bits = target_codewords * 8;
    let mut bits: Vec<u8> = Vec::with_capacity(target_bits);

    let push_bits = |buf: &mut Vec<u8>, val: usize, len: usize| {
        for shift in (0..len).rev() {
            buf.push(((val >> shift) & 1) as u8);
        }
    };

    // Byte mode indicator = 0100
    push_bits(&mut bits, 0b0100, 4);
    push_bits(&mut bits, bytes.len(), byte_mode_count_bits(version));
    for &b in bytes {
        push_bits(&mut bits, b as usize, 8);
    }

    // Terminator (up to 4 zero bits)
    let term_len = 4usize.min(target_bits.saturating_sub(bits.len()));
    push_bits(&mut bits, 0, term_len);

    // Pad to byte boundary
    while bits.len() % 8 != 0 {
        bits.push(0);
    }

    let mut out = vec![0u8; target_codewords];
    let filled_bytes = bits.len() / 8;
    for i in 0..filled_bytes {
        let mut b = 0u8;
        for j in 0..8 {
            b = (b << 1) | bits[i * 8 + j];
        }
        out[i] = b;
    }

    // Alternating pad codewords 0xEC, 0x11
    let pads = [0xECu8, 0x11u8];
    for i in filled_bytes..target_codewords {
        out[i] = pads[(i - filled_bytes) & 1];
    }

    out
}

fn interleave_with_ecc(gf: &GfTables, data_codewords: &[u8], spec: VersionBlockSpec) -> Vec<u8> {
    let mut data_blocks: Vec<&[u8]> = Vec::new();
    let mut ec_blocks: Vec<Vec<u8>> = Vec::new();
    let mut offset = 0usize;

    for _ in 0..spec.g1_blocks {
        let slice = &data_codewords[offset..offset + spec.g1_data_codewords];
        offset += spec.g1_data_codewords;
        data_blocks.push(slice);
        ec_blocks.push(rs_compute_remainder(gf, slice, spec.ec_codewords_per_block));
    }
    for _ in 0..spec.g2_blocks {
        let slice = &data_codewords[offset..offset + spec.g2_data_codewords];
        offset += spec.g2_data_codewords;
        data_blocks.push(slice);
        ec_blocks.push(rs_compute_remainder(gf, slice, spec.ec_codewords_per_block));
    }

    let total_blocks = data_blocks.len();
    let max_data_len = spec.g1_data_codewords.max(spec.g2_data_codewords);
    let mut out = Vec::with_capacity(data_codewords.len() + total_blocks * spec.ec_codewords_per_block);

    for col in 0..max_data_len {
        for block in &data_blocks {
            if col < block.len() {
                out.push(block[col]);
            }
        }
    }
    for col in 0..spec.ec_codewords_per_block {
        for ec in &ec_blocks {
            out.push(ec[col]);
        }
    }

    out
}

fn draw_function_patterns(
    version: usize,
    size: usize,
    modules: &mut [Vec<bool>],
    is_function: &mut [Vec<bool>],
) {
    let mut set_func = |row: isize, col: isize, dark: bool| {
        if row < 0 || col < 0 {
            return;
        }
        let (r, c) = (row as usize, col as usize);
        if r >= size || c >= size {
            return;
        }
        modules[r][c] = dark;
        is_function[r][c] = true;
    };

    let mut draw_finder = |top: isize, left: isize| {
        for dr in -1..=7 {
            for dc in -1..=7 {
                let in_outer = (0..=6).contains(&dr) && (0..=6).contains(&dc);
                let on_border = dr == 0 || dr == 6 || dc == 0 || dc == 6;
                let in_core = (2..=4).contains(&dr) && (2..=4).contains(&dc);
                set_func(top + dr, left + dc, in_outer && (on_border || in_core));
            }
        }
    };

    let sz = size as isize;
    draw_finder(0, 0);
    draw_finder(0, sz - 7);
    draw_finder(sz - 7, 0);

    // Timing patterns
    for i in 8..(size - 8) {
        set_func(6, i as isize, i % 2 == 0);
        set_func(i as isize, 6, i % 2 == 0);
    }

    // Alignment patterns
    let centers = alignment_centers(version);
    for &cr in centers {
        for &cc in centers {
            let overlaps_finder = (cr == 6 && cc == 6)
                || (cr == 6 && cc == size - 7)
                || (cr == size - 7 && cc == 6);
            if overlaps_finder {
                continue;
            }
            for dr in -2isize..=2 {
                for dc in -2isize..=2 {
                    let dist = dr.abs().max(dc.abs());
                    set_func(cr as isize + dr, cc as isize + dc, dist != 1);
                }
            }
        }
    }

    // Dark module + reserve format info modules
    set_func(sz - 8, 8, true);
    for i in 0..=8usize {
        if i != 6 {
            if !is_function[i][8] {
                modules[i][8] = false;
                is_function[i][8] = true;
            }
            if !is_function[8][i] {
                modules[8][i] = false;
                is_function[8][i] = true;
            }
        }
    }
    for i in 0..8usize {
        modules[8][size - 1 - i] = false;
        is_function[8][size - 1 - i] = true;
    }
    for i in 0..7usize {
        modules[size - 1 - i][8] = false;
        is_function[size - 1 - i][8] = true;
    }

    // Version info blocks (Versions 7..=10): BCH(18, 6) with generator 0x1F25
    if version >= 7 {
        let mut rem = (version as u32) << 12;
        for i in (12..=17).rev() {
            if ((rem >> i) & 1) != 0 {
                rem ^= 0x1f25 << (i - 12);
            }
        }
        let bits18 = ((version as u32) << 12) | rem;
        for i in 0..18usize {
            let dark = ((bits18 >> i) & 1) != 0;
            let a = size - 11 + (i % 3);
            let b = i / 3;
            modules[a][b] = dark;
            is_function[a][b] = true;
            modules[b][a] = dark;
            is_function[b][a] = true;
        }
    }
}

fn draw_format_bits(ec_level: QrEcLevel, mask: u8, size: usize, modules: &mut [Vec<bool>]) {
    let ec_bits: u32 = match ec_level {
        QrEcLevel::L => 0b01,
        QrEcLevel::M => 0b00,
    };
    let data5: u32 = (ec_bits << 3) | (mask as u32);
    let mut rem = data5 << 10;
    for i in (10..=14).rev() {
        if ((rem >> i) & 1) != 0 {
            rem ^= 0x537 << (i - 10);
        }
    }
    let bits15 = ((data5 << 10) | rem) ^ 0x5412;
    let bit = |i: usize| -> bool { ((bits15 >> i) & 1) != 0 };

    for i in 0..=5 {
        modules[i][8] = bit(i);
    }
    modules[7][8] = bit(6);
    modules[8][8] = bit(7);
    modules[8][7] = bit(8);
    for i in 9..=14 {
        modules[8][14 - i] = bit(i);
    }

    for i in 0..=7 {
        modules[8][size - 1 - i] = bit(i);
    }
    for i in 8..=14 {
        modules[size - 15 + i][8] = bit(i);
    }
    modules[size - 8][8] = true;
}

fn mask_condition(mask: u8, row: usize, col: usize) -> bool {
    match mask {
        0 => (row + col) % 2 == 0,
        1 => row % 2 == 0,
        2 => col % 3 == 0,
        3 => (row + col) % 3 == 0,
        4 => (row / 2 + col / 3) % 2 == 0,
        5 => ((row * col) % 2) + ((row * col) % 3) == 0,
        6 => (((row * col) % 2) + ((row * col) % 3)) % 2 == 0,
        7 => (((row + col) % 2) + ((row * col) % 3)) % 2 == 0,
        _ => false,
    }
}

fn compute_penalty_score(modules: &[Vec<bool>]) -> u32 {
    let n = modules.len();
    let mut score = 0u32;

    // Rule 1: runs of >= 5 identical modules in rows and columns
    for row in modules {
        let mut run_color = row[0];
        let mut run_len = 1u32;
        for &cell in &row[1..] {
            if cell == run_color {
                run_len += 1;
            } else {
                if run_len >= 5 {
                    score += 3 + (run_len - 5);
                }
                run_color = cell;
                run_len = 1;
            }
        }
        if run_len >= 5 {
            score += 3 + (run_len - 5);
        }
    }

    for c in 0..n {
        let mut run_color = modules[0][c];
        let mut run_len = 1u32;
        for r in 1..n {
            if modules[r][c] == run_color {
                run_len += 1;
            } else {
                if run_len >= 5 {
                    score += 3 + (run_len - 5);
                }
                run_color = modules[r][c];
                run_len = 1;
            }
        }
        if run_len >= 5 {
            score += 3 + (run_len - 5);
        }
    }

    // Rule 2: 2x2 blocks of same-colored modules
    for r in 0..(n - 1) {
        for c in 0..(n - 1) {
            let color = modules[r][c];
            if color == modules[r][c + 1]
                && color == modules[r + 1][c]
                && color == modules[r + 1][c + 1]
            {
                score += 3;
            }
        }
    }

    // Rule 3: 1:1:3:1:1 finder-like patterns preceded or followed by 4 light modules
    let is_finder_run_at = |line: &[bool], idx: usize| -> bool {
        let core = line[idx]
            && !line[idx + 1]
            && line[idx + 2]
            && line[idx + 3]
            && line[idx + 4]
            && !line[idx + 5]
            && line[idx + 6];
        if !core {
            return false;
        }
        let left_light = idx >= 4
            && !line[idx - 1]
            && !line[idx - 2]
            && !line[idx - 3]
            && !line[idx - 4];
        let right_light = idx + 10 < line.len()
            && !line[idx + 7]
            && !line[idx + 8]
            && !line[idx + 9]
            && !line[idx + 10];
        left_light || right_light
    };

    for row in modules {
        for i in 0..=(n - 7) {
            if is_finder_run_at(row, i) {
                score += 40;
            }
        }
    }

    let mut col_buf = vec![false; n];
    for c in 0..n {
        for r in 0..n {
            col_buf[r] = modules[r][c];
        }
        for i in 0..=(n - 7) {
            if is_finder_run_at(&col_buf, i) {
                score += 40;
            }
        }
    }

    // Rule 4: dark/light balance
    let mut dark_count = 0usize;
    for row in modules {
        for &cell in row {
            if cell {
                dark_count += 1;
            }
        }
    }
    let total = n * n;
    let diff = (dark_count * 20).abs_diff(total * 10);
    let k = diff.div_ceil(total).saturating_sub(1);
    score += (k as u32) * 10;

    score
}

/// Encode an arbitrary UTF-8 string into an ISO/IEC 18004 QR matrix (Versions 1–10).
pub fn encode_qr_matrix(text: &str, preferred_ec: QrEcLevel) -> Result<QrMatrix, String> {
    let bytes = text.as_bytes();
    let (version, ec_level) = choose_version_and_ec(bytes.len(), preferred_ec)?;
    let spec = spec_for(ec_level, version);
    let size = 17 + version * 4;

    let gf = gf_tables();
    let data_cw = build_data_codewords(bytes, version, spec);
    let all_codewords = interleave_with_ecc(&gf, &data_cw, spec);

    let mut base_modules = vec![vec![false; size]; size];
    let mut is_function = vec![vec![false; size]; size];
    draw_function_patterns(version, size, &mut base_modules, &mut is_function);

    // Place interleaved bits in upward/downward 2-column zig-zag
    let mut bit_idx = 0usize;
    let total_bits = all_codewords.len() * 8;
    let mut upward = true;
    let mut right_col = (size - 1) as isize;

    while right_col >= 1 {
        if right_col == 6 {
            right_col = 5; // Skip vertical timing column
        }
        for step in 0..size {
            let row = if upward { size - 1 - step } else { step };
            for dx in 0..2isize {
                let col = (right_col - dx) as usize;
                if !is_function[row][col] {
                    let mut dark = false;
                    if bit_idx < total_bits {
                        dark = ((all_codewords[bit_idx >> 3] >> (7 - (bit_idx & 7))) & 1) != 0;
                        bit_idx += 1;
                    }
                    base_modules[row][col] = dark;
                }
            }
        }
        upward = !upward;
        right_col -= 2;
    }

    let mut best_mask = 0u8;
    let mut best_penalty = u32::MAX;
    let mut best_grid = base_modules.clone();

    for mask in 0..8u8 {
        let mut candidate = base_modules.clone();
        for r in 0..size {
            for c in 0..size {
                if !is_function[r][c] && mask_condition(mask, r, c) {
                    candidate[r][c] = !candidate[r][c];
                }
            }
        }
        draw_format_bits(ec_level, mask, size, &mut candidate);
        let penalty = compute_penalty_score(&candidate);
        if penalty < best_penalty {
            best_penalty = penalty;
            best_mask = mask;
            best_grid = candidate;
        }
    }

    Ok(QrMatrix {
        version,
        size,
        ec_level,
        mask: best_mask,
        modules: best_grid,
    })
}

/// Render a `QrMatrix` using crisp Unicode half-block characters (`█`, `▀`, `▄`, `' '`)
/// with `quiet_zone` light modules on all 4 sides.
pub fn render_unicode_qr_matrix(matrix: &QrMatrix, quiet_zone: usize) -> String {
    let total = matrix.size + quiet_zone * 2;
    let is_dark = |padded_r: usize, padded_c: usize| -> bool {
        if padded_r < quiet_zone || padded_c < quiet_zone {
            return false;
        }
        let r = padded_r - quiet_zone;
        let c = padded_c - quiet_zone;
        if r >= matrix.size || c >= matrix.size {
            return false;
        }
        matrix.modules[r][c]
    };

    let line_count = total.div_ceil(2);
    let mut out = String::with_capacity(line_count * (total * 3 + 1));

    for row_pair in 0..line_count {
        if row_pair > 0 {
            out.push('\n');
        }
        let top_r = row_pair * 2;
        let bot_r = top_r + 1;
        for c in 0..total {
            let top = is_dark(top_r, c);
            let bot = is_dark(bot_r, c);
            let ch = match (top, bot) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            };
            out.push(ch);
        }
    }

    out
}

/// Encode `text` into an ISO/IEC 18004 QR code and render as a compact terminal Unicode block
/// with a 2-module quiet zone on all 4 sides.
pub fn render_unicode_qr(text: &str) -> Result<String, String> {
    let matrix = encode_qr_matrix(text, QrEcLevel::M)?;
    Ok(render_unicode_qr_matrix(&matrix, 2))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_halfblock_grid(rendered: &str) -> Vec<Vec<bool>> {
        let lines: Vec<&str> = rendered.split('\n').collect();
        let width = lines.first().map(|l| l.chars().count()).unwrap_or(0);
        let mut grid = Vec::with_capacity(lines.len() * 2);
        for line in lines {
            assert_eq!(line.chars().count(), width, "every QR row must have uniform width");
            let mut top_row = Vec::with_capacity(width);
            let mut bot_row = Vec::with_capacity(width);
            for ch in line.chars() {
                let (t, b) = match ch {
                    '█' => (true, true),
                    '▀' => (true, false),
                    '▄' => (false, true),
                    ' ' => (false, false),
                    other => panic!("unexpected QR character {:?}", other),
                };
                top_row.push(t);
                bot_row.push(b);
            }
            grid.push(top_row);
            grid.push(bot_row);
        }
        grid
    }

    fn assert_finder_pattern(modules: &[Vec<bool>], top: usize, left: usize) {
        for r in 0..7 {
            for c in 0..7 {
                let expected = r == 0 || r == 6 || c == 0 || c == 6 || ((2..=4).contains(&r) && (2..=4).contains(&c));
                assert_eq!(
                    modules[top + r][left + c],
                    expected,
                    "finder mismatch at ({}, {})",
                    top + r,
                    left + c
                );
            }
        }
    }

    #[test]
    fn test_qr_matrix_finder_timing_and_unicode_halfblock_quiet_zone() {
        let uri = "dudu://pair?url=http%3A%2F%2F100.101.202.55%3A7341&code=12345678&name=My%20Mac";
        let matrix = encode_qr_matrix(uri, QrEcLevel::M).unwrap();
        assert!((1..=10).contains(&matrix.version));
        assert_eq!(matrix.size, 17 + matrix.version * 4);
        assert_eq!(matrix.modules.len(), matrix.size);

        // Verify 3 corner 7x7 finder patterns & dark module
        assert_finder_pattern(&matrix.modules, 0, 0);
        assert_finder_pattern(&matrix.modules, 0, matrix.size - 7);
        assert_finder_pattern(&matrix.modules, matrix.size - 7, 0);
        assert!(matrix.modules[matrix.size - 8][8]);

        // Verify Unicode rendering dimensions & exact 2-module quiet zone round-trip
        let rendered = render_unicode_qr(uri).unwrap();
        assert!(!rendered.trim().is_empty());
        assert!(rendered.contains('█'));

        let decoded = decode_halfblock_grid(&rendered);
        let expected_padded = matrix.size + 4; // 2-module quiet zone on left/right/top/bottom
        assert_eq!(decoded[0].len(), expected_padded);
        assert!(decoded.len() >= expected_padded);

        for r in 0..decoded.len() {
            for c in 0..expected_padded {
                let in_qr = (2..2 + matrix.size).contains(&r) && (2..2 + matrix.size).contains(&c);
                if in_qr {
                    assert_eq!(decoded[r][c], matrix.modules[r - 2][c - 2]);
                } else {
                    assert!(!decoded[r][c], "quiet zone must be light at ({}, {})", r, c);
                }
            }
        }
    }

    #[test]
    fn test_qr_versions_1_to_10_and_overflow_rejection() {
        let v1 = encode_qr_matrix("HELLO", QrEcLevel::M).unwrap();
        assert_eq!(v1.version, 1);
        assert_eq!(v1.size, 21);

        // 250 bytes falls back from M (max 213) to L (max 271) in Version 10
        let v10 = encode_qr_matrix(&"x".repeat(250), QrEcLevel::M).unwrap();
        assert_eq!(v10.version, 10);
        assert_eq!(v10.ec_level, QrEcLevel::L);
        assert_eq!(v10.size, 57);

        // > 271 bytes cleanly errors
        assert!(encode_qr_matrix(&"x".repeat(280), QrEcLevel::M).is_err());
    }
}
