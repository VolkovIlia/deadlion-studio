struct Document {
    text: String,
    revision: u64,
    history: Vec<(String, u64)>,
}

impl Document {
    fn save(&mut self, text: &str) {
        self.history.push((self.text.clone(), self.revision));
        self.text = text.to_string();
        self.revision += 1;
    }

    fn undo(&mut self) -> bool {
        match self.history.pop() {
            Some((text, revision)) => {
                self.text = text;
                self.revision = revision;
                true
            }
            None => false,
        }
    }
}

#[test]
fn persistence_revision_continuity() {
    let mut document = Document { text: String::new(), revision: 0, history: Vec::new() };
    document.save("a");
    document.save("ab");
    assert_eq!(document.revision, 2);
    assert!(document.undo());
    assert_eq!(document.text, "a");
    assert_eq!(document.revision, 1, "undo must restore the prior revision");
}
