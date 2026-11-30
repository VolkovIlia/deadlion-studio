#[derive(PartialEq, Eq, Debug)]
enum State {
    Collecting,
    Recovery,
    Finished,
}

struct Engine {
    state: State,
}

impl Engine {
    fn finalize(&mut self) {
        if self.state == State::Finished {
            return;
        }
    }

    fn transition(&mut self) {
        self.finalize();
        if self.state != State::Finished {
            self.state = State::Collecting;
        }
    }
}

#[test]
fn terminal_state_absorption() {
    let mut engine = Engine { state: State::Finished };
    engine.transition();
    assert_eq!(engine.state, State::Finished, "a terminal state must absorb later transitions");
}
