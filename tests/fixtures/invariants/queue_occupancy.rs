struct Metrics {
    high_water: usize,
    depth: usize,
}

impl Metrics {
    fn pushed(&mut self) {
        self.depth += 1;
        self.high_water = self.high_water.max(self.depth);
    }

    fn popped(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }
}

#[test]
fn queue_occupancy_bounds() {
    let mut metrics = Metrics { high_water: 0, depth: 0 };
    for _ in 0..5 {
        metrics.pushed();
        metrics.popped();
    }
    assert_eq!(metrics.high_water, 1, "high_water must track occupancy, not cumulative pushes");
}
