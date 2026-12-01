use std::env;

// A callback that appends one cell then rebuilds the whole derived state is
// quadratic: the rebuild walks the full capacity after every accepted cell.
fn rebuild(n: usize) -> (u64, u64) {
    let mut cells: Vec<u64> = Vec::new();
    let mut work = 0u64;
    let mut total = 0u64;
    for i in 0..n {
        cells.push(i as u64);
        total = 0;
        for cell in 0..n {
            let value = if cell <= i { cells[cell] } else { 0 };
            total = total.wrapping_mul(31).wrapping_add(value);
            work += 1;
        }
    }
    (work, total)
}

// The incremental variant folds only the incident update into the running total.
fn incremental(n: usize) -> (u64, u64) {
    let mut total = 0u64;
    let mut work = 0u64;
    for i in 0..n {
        total = total.wrapping_mul(31).wrapping_add(i as u64);
        work += 1;
    }
    (work, total)
}

// Deterministic work proxies: bytes copied/hashed/written in a document,
// and incident terms evaluated during a trial objective update.
fn document(n: usize, incremental: bool) -> (u64, u64) {
    let mut bytes = Vec::new();
    let mut hash = 0u64;
    let mut work = 0u64;
    for i in 0..n {
        bytes.push((i % 251) as u8);
        if incremental {
            hash = hash.wrapping_mul(31).wrapping_add(bytes[i] as u64);
            work += 1;
        } else {
            let copy = bytes.clone();
            hash = copy.iter().fold(0u64, |h, b| h.wrapping_mul(31).wrapping_add(*b as u64));
            work += (copy.len() * 3) as u64;
        }
    }
    (work, hash)
}

fn objective(values: &[u64]) -> u64 {
    values.iter().enumerate().fold(0, |sum, (i, v)|
        sum.wrapping_add((i as u64 + 1).wrapping_mul(*v)))
}

fn trials(n: usize, incremental: bool) -> (u64, u64) {
    let mut values: Vec<u64> = (0..n as u64).collect();
    let mut cost = objective(&values);
    let mut work = n as u64;
    let mut digest = 0u64;
    for a in 0..n {
        let b = (a + 1) % n;
        if incremental {
            let wa = a as u64 + 1;
            let wb = b as u64 + 1;
            cost = cost.wrapping_sub(wa.wrapping_mul(values[a]))
                .wrapping_sub(wb.wrapping_mul(values[b]))
                .wrapping_add(wa.wrapping_mul(values[b]))
                .wrapping_add(wb.wrapping_mul(values[a]));
            values.swap(a, b);
            work += 2;
        } else {
            values.swap(a, b);
            cost = objective(&values);
            work += n as u64;
        }
        digest = digest.wrapping_mul(31).wrapping_add(cost);
    }
    (work, digest)
}

fn main() {
    let mut args = env::args().skip(1);
    let mode = args.next().expect("mode");
    let n: usize = args.next().expect("size").parse().expect("integer size");
    let (work, digest) = match mode.as_str() {
        "rebuild" => rebuild(n),
        "incremental" => incremental(n),
        "document-full" => document(n, false),
        "document-delta" => document(n, true),
        "objective-full" => trials(n, false),
        "objective-delta" => trials(n, true),
        _ => panic!("unknown mode"),
    };
    println!("{} {}", work, digest);
}
