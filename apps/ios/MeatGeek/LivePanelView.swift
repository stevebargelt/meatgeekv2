import MeatGeekKit
import SwiftUI

/// An active cook's live readings: a badge (the Device's state and its
/// latest Reading's age, "Live · last Reading 3 s ago", or the app's own
/// Connecting…, Reconnecting…, Sign in again), Smoker (with its target) and
/// Probes 1–4, and when the reading was taken.
/// Re-read every second, so the ages advance without a new message. Mirrors apps/web/src/live/live-panel.tsx, except that the
/// web panel does not show the Smoker Target yet.
struct LivePanelView: View {
    let model: LivePanelModel

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            let display = model.display()
            Section {
                if display.showsSignedOutNote {
                    Text(LivePanelModel.signedOutNote)
                        .foregroundStyle(.red)
                        .accessibilityIdentifier(AccessibilityID.liveSignedOut)
                }
                if display.showsFirstReadingNote {
                    Text(LivePanelModel.firstReadingNote)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier(AccessibilityID.liveFirstReading)
                }
                ForEach(display.channels) { channel in
                    VStack(alignment: .leading, spacing: 2) {
                        LabeledContent(channel.label) {
                            Text(channel.text)
                                .monospacedDigit()
                                .accessibilityIdentifier(AccessibilityID.liveChannel(channel.id))
                        }
                        // The target beside the reading, on a line of its
                        // own so the reading reads as it did before targets.
                        if let target = channel.target {
                            HStack(spacing: 8) {
                                Spacer()
                                Text(target)
                                    .foregroundStyle(.secondary)
                                    .accessibilityLabel("\(channel.label), \(target)")
                                    .accessibilityIdentifier(AccessibilityID.liveTarget(channel.id))
                            }
                            .font(.caption)
                            .monospacedDigit()
                        }
                    }
                }
                Text(display.readingTime)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier(AccessibilityID.liveReadingTime)
                // #401: only when the live proof launched the app with
                // MEATGEEK_LIVE_LOG=1; it prints this after step 5.
                if let log = model.connectionLog {
                    Text(log.text.isEmpty ? "No connection log yet" : log.text)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier(AccessibilityID.liveConnectionLog)
                }
            } header: {
                HStack {
                    Text("Live readings")
                    Spacer()
                    LiveBadge(state: display.state, text: display.badge)
                }
            }
        }
    }
}

/// The panel's state as a coloured capsule.
struct LiveBadge: View {
    let state: LivePanelState
    let text: String

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .textCase(nil)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .foregroundStyle(.white)
            .background(color, in: Capsule())
            .accessibilityIdentifier(AccessibilityID.liveBadge)
            .accessibilityValue(state.rawValue)
    }

    private var color: Color {
        switch state {
        case .live: .green
        case .online, .unknown, .connecting: .gray
        case .offline, .reconnecting, .signedOut: .orange
        }
    }
}

/// UI test mode only, in the cook screen's navigation bar: the stub hub's
/// hooks, so a UI test can drop the connection, let it reconnect, move the
/// clock on, and stop the cook from "another client".
struct LiveTestMenu: View {
    let controls: StubLive
    let cookID: String

    var body: some View {
        Menu("UI test", systemImage: "ladybug") {
            Button("Drop connection") { controls.dropConnection() }
                .accessibilityIdentifier(AccessibilityID.liveTestDrop)
            Button("Reconnect now") { controls.reconnectNow() }
                .accessibilityIdentifier(AccessibilityID.liveTestReconnect)
            Button("Advance clock 3 min") { controls.advanceClock(by: 180) }
                .accessibilityIdentifier(AccessibilityID.liveTestAdvanceClock)
            Button("Send cook_stopped") { Task { await controls.sendCookStopped(cookID: cookID) } }
                .accessibilityIdentifier(AccessibilityID.liveTestCookStopped)
        }
        .accessibilityIdentifier(AccessibilityID.liveTestMenu)
    }
}
