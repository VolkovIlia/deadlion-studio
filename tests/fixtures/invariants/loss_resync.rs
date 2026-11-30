struct Queue {
    items: Vec<u8>,
    capacity: usize,
    lost: usize,
}

impl Queue {
    fn push(&mut self, value: u8) -> bool {
        if self.items.len() == self.capacity {
            self.lost += 1;
            return false;
        }
        self.items.push(value);
        true
    }

    fn needs_resync(&self) -> bool {
        self.lost > 0
    }
}

#[test]
fn loss_handling_resync() {
    let mut queue = Queue { items: Vec::new(), capacity: 2, lost: 0 };
    assert!(queue.push(1));
    assert!(queue.push(2));
    assert!(!queue.push(3), "an overflowing push is dropped");
    assert!(queue.needs_resync(), "dropped input requires an explicit resync");
}
