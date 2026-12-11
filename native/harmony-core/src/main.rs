use std::io;

fn main() {
    let input = io::stdin();
    let output = io::stdout();
    if harmony_core::serve(input.lock(), output.lock()).is_err() {
        // Workspace text belongs on neither stderr nor an uncorrelated protocol response.
        eprintln!("harmony-core: protocol stream failed");
        std::process::exit(2);
    }
}
