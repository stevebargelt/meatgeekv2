import Foundation

/// Thrown by `Deadline.within(_:sleep:_:)` when the time ran out before the
/// work answered.
public struct DeadlinePassed: Error, Equatable, Sendable {
    public let after: Duration
}

/// Bounds work that may never answer (#480).
///
/// Cancelling a task is not enough: a callback that is never called back,
/// such as MSAL's `acquireTokenSilent` behind a continuation, ignores the
/// cancellation, and a task group would wait for it. `within` returns when
/// the first of the work and the deadline finishes, cancels the other, and
/// drops whatever the work answers later.
enum Deadline {
    /// `operation`'s answer, or `DeadlinePassed` once `limit` has passed on
    /// `sleep`.
    @MainActor
    static func within<T: Sendable>(
        _ limit: Duration,
        sleep: @escaping LiveSleep,
        _ operation: @escaping @MainActor () async throws -> T
    ) async throws -> T {
        let race = Race<T>()
        let result = await withCheckedContinuation { (continuation: CheckedContinuation<Result<T, any Error>, Never>) in
            race.begin(continuation)
            race.add(Task { @MainActor in
                do {
                    race.finish(.success(try await operation()))
                } catch {
                    race.finish(.failure(error))
                }
            })
            race.add(Task {
                do {
                    try await sleep(limit)
                } catch {
                    return
                }
                race.finish(.failure(DeadlinePassed(after: limit)))
            })
        }
        return try result.get()
    }
}

/// The one continuation both sides race to resume; the first wins.
private final class Race<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Result<T, any Error>, Never>?
    private var tasks: [Task<Void, Never>] = []
    private var done = false

    func begin(_ continuation: CheckedContinuation<Result<T, any Error>, Never>) {
        lock.withLock { self.continuation = continuation }
    }

    /// Holds a side's task, to cancel it when the other wins. One added
    /// after the race ended is cancelled at once.
    func add(_ task: Task<Void, Never>) {
        let ended = lock.withLock {
            if !done { tasks.append(task) }
            return done
        }
        if ended { task.cancel() }
    }

    func finish(_ result: Result<T, any Error>) {
        let won: (CheckedContinuation<Result<T, any Error>, Never>, [Task<Void, Never>])? = lock.withLock {
            guard !done, let continuation else { return nil }
            done = true
            self.continuation = nil
            let losers = tasks
            tasks = []
            return (continuation, losers)
        }
        guard let (continuation, losers) = won else { return }
        for task in losers { task.cancel() }
        continuation.resume(returning: result)
    }
}
