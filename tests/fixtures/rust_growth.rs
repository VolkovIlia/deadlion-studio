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

fn main() {
    let mut args = env::args().skip(1);
    let mode = args.next().expect("mode");
    let n: usize = args.next().expect("size").parse().expect("integer size");
    let (work, digest) = if mode == "rebuild" { rebuild(n) } else { incremental(n) };
    println!("{} {}", work, digest);
}
