/// A screen's first load, run once in a task of its own (#492).
///
/// SwiftUI cancels a `.task` when its view goes away: a tab switch cancels
/// the Cooks tab's `devices.start()` while the Devices tab starts its own.
/// Here the load runs in a task no caller owns, so a cancelled caller does
/// not cancel it (that caller still waits for it to end), and a caller that
/// comes later waits for the same load instead of finding it "started" and
/// returning to an empty screen. A load that answered nothing
/// (`load` returns false, e.g. URLSession cancelled its request) is not
/// counted, so the next caller loads again.
@MainActor
final class FirstLoad {
    private var task: Task<Bool, Never>?

    /// Runs `load` unless a load ran or is running; waits for it either way.
    func run(_ load: @escaping @MainActor () async -> Bool) async {
        let task = self.task ?? Task { await load() }
        self.task = task
        if await !task.value, self.task == task {
            self.task = nil
        }
    }

    /// Something else loaded the screen (e.g. a filter change): `run` does nothing.
    func skip() {
        task = Task { true }
    }
}
