import MeatGeekKit
import SwiftUI

extension AppScenePhase {
    /// SwiftUI's scene phase, for the models in MeatGeekKit. A phase SwiftUI
    /// adds later counts as `inactive`: still in the foreground.
    init(_ phase: ScenePhase) {
        switch phase {
        case .active: self = .active
        case .background: self = .background
        case .inactive: self = .inactive
        @unknown default: self = .inactive
        }
    }
}
