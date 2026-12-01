public import MeatGeekAPI
import Observation

/// Who is signed in, from `GET /users/me`: the name in the account menu on
/// the signed-in tabs' navigation bar.
@MainActor
@Observable
public final class ProfileModel {
    public enum State: Equatable, Sendable {
        case loading
        /// The profile's name.
        case loaded(displayName: String)
        /// No MeatGeek profile yet (404 USER_NOT_FOUND, until the first
        /// PUT /users/me): the account's own name stands in.
        case noProfile(displayName: String)
        case failed(String)
    }

    public private(set) var state: State = .loading
    /// The profile as last read or saved; nil before, or with none.
    public private(set) var user: Components.Schemas.User?

    @ObservationIgnored private let session: SessionModel

    public init(session: SessionModel) {
        self.session = session
    }

    /// Loads the profile. A 401 or a token that needs sign-in ends the
    /// session (see `SessionModel.perform(_:)`) instead of showing an error.
    /// A cancelled load (the view's `.task` went away) puts back what was
    /// shown before it (#492).
    public func load() async {
        let before = state
        state = .loading
        do {
            let output = try await session.perform { api in try await api.getUserProfile() }
            switch output {
            case .ok(let ok):
                let user = try ok.body.json
                self.user = user
                state = .loaded(displayName: user.name)
            case .unauthorized:
                session.endSession()
            case .notFound:
                state = .noProfile(displayName: accountName)
            case .internalServerError:
                state = .failed("The server could not load your profile. Try again later.")
            case .undocumented(let statusCode, _):
                state = .failed("Your profile could not be loaded (HTTP \(statusCode)).")
            }
        } catch SessionError.sessionEnded {
            // The session is signed out; the root screen shows why.
        } catch is CancellationError {
            state = before
        } catch {
            state = .failed("Your profile could not be loaded. \(SessionModel.describe(error))")
        }
    }

    /// The Owner's default Smoker Range (#295): what a cook started from
    /// now on gets, ± °F; 25 until it is set.
    public var defaultSmokerRange: Double {
        user?.preferences.defaultSmokerRange ?? SmokerValidation.defaultRange
    }

    /// Whether settings offer the default Smoker Range: once the profile is
    /// read, or once it is known there is none (saving creates it, #546).
    public var canEditDefaultSmokerRange: Bool {
        if user != nil { return true }
        if case .noProfile = state { return true }
        return false
    }

    /// Editing the default Smoker Range in settings (#371). PUT /users/me
    /// needs a name and email: the profile's, or with no profile yet the
    /// signed-in account's, so saving creates the profile (#546). Nil while
    /// neither is known (`canEditDefaultSmokerRange`).
    public func editDefaultSmokerRange() -> DefaultSmokerRangeModel? {
        let onSaved: (Components.Schemas.User) -> Void = { [weak self] saved in
            self?.user = saved
            self?.state = .loaded(displayName: saved.name)
        }
        if let user {
            return DefaultSmokerRangeModel(
                name: user.name, email: user.email, range: user.preferences.defaultSmokerRange,
                session: session, onSaved: onSaved
            )
        }
        guard case .noProfile = state else { return nil }
        // An account with no email sends a blank one: the API's 400 says why
        // in the sheet.
        return DefaultSmokerRangeModel(
            name: accountName, email: account?.email ?? "", range: nil, session: session, onSaved: onSaved
        )
    }

    private var account: SignedInAccount? {
        if case .signedIn(let account) = session.state { return account }
        return nil
    }

    private var accountName: String {
        account?.displayName ?? ""
    }
}
