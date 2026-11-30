struct Engine {
    cell_index: usize,
    phase: u8,
    origin: i64,
}

impl Engine {
    fn accept(&mut self) {
        self.cell_index += 1;
        self.phase = (self.phase + 1) % 4;
    }

    fn retry(&mut self, origin: i64) {
        self.origin = origin;
        self.cell_index = 0;
        self.phase = 0;
    }
}

#[test]
fn retry_phase_index_consistency() {
    let mut engine = Engine { cell_index: 0, phase: 0, origin: 0 };
    for _ in 0..3 {
        engine.accept();
    }
    engine.retry(100);
    assert_eq!(engine.cell_index, 0, "retry must rebase the cell index");
    assert_eq!(engine.phase, 0, "retry must reset the phase");
    assert_eq!(engine.origin, 100);
}
