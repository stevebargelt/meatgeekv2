import XCTest

/// The live proof's pure parts, which need no app, network or input: the
/// TOTP port (the same vectors as apps/web-e2e/live/helpers.test.ts) and the
/// input check. They run with the `Live` test plan, before the proof itself.
final class LiveOfflineTests: XCTestCase {
    /// RFC 6238 appendix B's SHA-1 secret, "12345678901234567890", in base32.
    static let rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

    /// #656: a failed step's line names the app's requests still waiting.
    func testFailLineNamesTheRequestsStillWaiting() {
        let failure = LiveFailure("start: none of the cook screen, refused within 30 s")
        XCTAssertEqual(
            LiveSteps.failLine("4. start a cook", seconds: "40.5", error: failure, waiting: nil),
            "FAIL 4. start a cook (40.5 s): start: none of the cook screen, refused within 30 s"
        )
        XCTAssertEqual(
            LiveSteps.failLine("4. start a cook", seconds: "40.5", error: failure, waiting: ""),
            "FAIL 4. start a cook (40.5 s): start: none of the cook screen, refused within 30 s"
        )
        XCTAssertEqual(
            LiveSteps.failLine(
                "4. start a cook", seconds: "40.5", error: failure,
                waiting: "GET /cooks/c1 sent 31.2 s ago, token after 0.1 s, no answer\nPOST /negotiate sent 2.0 s ago, no access token yet"
            ),
            "FAIL 4. start a cook (40.5 s): start: none of the cook screen, refused within 30 s"
                + "; waiting: GET /cooks/c1 sent 31.2 s ago, token after 0.1 s, no answer"
                + "; POST /negotiate sent 2.0 s ago, no access token yet"
        )
    }

    /// #1036: a stop that got no answer is tapped again, up to three more
    /// times; any other stop problem fails the step at once.
    func testStopCookIsTappedAgainOnlyAfterNoAnswer() {
        // Run 50469927636's problem, word for word.
        let noAnswer = "Stopping the cook got no answer. It may have stopped: tap Stop cook again to check, "
            + "which is safe either way. (Attempt 1: no answer from the API. Attempt 2: no answer from the API.)"
        XCTAssertTrue(StopAgain.tapAgain(after: noAnswer, tapsAgainSoFar: 0))
        XCTAssertTrue(StopAgain.tapAgain(after: noAnswer, tapsAgainSoFar: 2))
        XCTAssertFalse(StopAgain.tapAgain(after: noAnswer, tapsAgainSoFar: 3), "the fourth no-answer fails the step")
        XCTAssertFalse(StopAgain.tapAgain(after: "This cook was not found", tapsAgainSoFar: 0))
        XCTAssertFalse(
            StopAgain.tapAgain(after: "The cook was stopped, but the device was not told. Retry to tell the device.", tapsAgainSoFar: 0)
        )
        XCTAssertFalse(StopAgain.tapAgain(after: nil, tapsAgainSoFar: 0), "an unread problem fails the step")
    }

    /// #1036: a claim that got no answer is tapped again, up to two more
    /// times; any other claim problem fails the step at once.
    func testClaimIsTappedAgainOnlyAfterNoAnswer() {
        // Run 49851032389's problem, word for word.
        let noAnswer = "The MeatGeek API did not answer within 15 seconds. Try again."
        XCTAssertTrue(ClaimAgain.tapAgain(after: noAnswer, tapsAgainSoFar: 0))
        XCTAssertTrue(ClaimAgain.tapAgain(after: noAnswer, tapsAgainSoFar: 1))
        XCTAssertFalse(ClaimAgain.tapAgain(after: noAnswer, tapsAgainSoFar: 2), "the third no-answer fails the step")
        XCTAssertFalse(
            ClaimAgain.tapAgain(
                after: "That code doesn't match this device, or it has expired or been used. "
                    + "Run the setup command on the device again to get a fresh code.",
                tapsAgainSoFar: 0
            ),
            "a refused code is spent: tapping again cannot claim"
        )
        XCTAssertFalse(ClaimAgain.tapAgain(after: "The device service is busy — try again.", tapsAgainSoFar: 0))
        XCTAssertFalse(ClaimAgain.tapAgain(after: nil, tapsAgainSoFar: 0), "an unread problem fails the step")
        // Each tap's wait outlasts the app's two 15 s attempts.
        XCTAssertGreaterThan(ClaimAgain.bound, 30)
    }

    func testTOTPMatchesTheRFC6238Vectors() {
        let vectors: [(TimeInterval, String)] = [
            (59, "94287082"), (1_111_111_109, "07081804"), (1_234_567_890, "89005924"), (20_000_000_000, "65353130"),
        ]
        for (seconds, code) in vectors {
            XCTAssertEqual(TOTP.code(secret: Self.rfcSecret, at: Date(timeIntervalSince1970: seconds), digits: 8), code, "T=\(seconds)")
        }
        XCTAssertEqual(TOTP.code(secret: Self.rfcSecret, at: Date(timeIntervalSince1970: 59)), "287082")
    }

    func testTOTPAcceptsTheSecretGroupedLowerCaseAndPadded() {
        XCTAssertEqual(TOTP.normalize("gezd gnbv-gy3t qojq gezd gnbv gy3t qojq===="), Self.rfcSecret)
        XCTAssertEqual(TOTP.code(secret: "gezd gnbv gy3t qojq gezd gnbv gy3t qojq", at: Date(timeIntervalSince1970: 59)), "287082")
    }

    /// An Entra authenticator-app secret is 16 base32 characters: 10 bytes.
    func testTOTPAcceptsATenByteSecretAsEntraIssues() {
        XCTAssertEqual(TOTP.code(secret: "jbsw y3dp ehpk 3pxp", at: Date(timeIntervalSince1970: 59)), "996554")
        XCTAssertEqual(TOTP.code(secret: "jbsw y3dp ehpk 3pxp", at: Date(timeIntervalSince1970: 1_111_111_109)), "071271")
    }

    func testTOTPRefusesASecretThatIsNotBase32() {
        XCTAssertNil(TOTP.code(secret: "not base32!", at: Date(timeIntervalSince1970: 59)))
        XCTAssertNil(TOTP.code(secret: "", at: Date(timeIntervalSince1970: 59)))
    }

    func testTOTPCountsDownTheWindow() {
        XCTAssertEqual(TOTP.secondsLeftInWindow(at: Date(timeIntervalSince1970: 60)), 30)
        XCTAssertEqual(TOTP.secondsLeftInWindow(at: Date(timeIntervalSince1970: 89.75)), 0.25)
    }

    func testAPastedFieldHoldsTheSameText() {
        XCTAssertTrue(Live.holds("someone@example.com", "someone@example.com", shown: .asIs))
        XCTAssertFalse(Live.holds("", "someone@example.com", shown: .asIs))
        XCTAssertFalse(Live.holds("Email, phone, or Skype", "someone@example.com", shown: .asIs))
        XCTAssertFalse(Live.holds(nil, "someone@example.com", shown: .asIs))
        XCTAssertFalse(Live.holds("", "", shown: .asIs), "an empty secret never counts as pasted")
    }

    func testAPastedSecureFieldHoldsOneBulletPerCharacter() {
        XCTAssertTrue(Live.holds("••••••", "hunter", shown: .bullets))
        XCTAssertFalse(Live.holds("•••••", "hunter", shown: .bullets))
        XCTAssertFalse(Live.holds("", "hunter", shown: .bullets))
        XCTAssertFalse(Live.holds("Password", "hunter", shown: .bullets))
    }

    func testAPastedClaimCodeHoldsTheSameSymbolsReformatted() {
        XCTAssertTrue(Live.holds("ABCD-EFGH-JKLM", "abcd efgh jklm", shown: .reformatted))
        XCTAssertTrue(Live.holds("ABCD-EFGH-JKLM", "ABCDEFGHJKLM", shown: .reformatted))
        XCTAssertFalse(Live.holds("ABCD-EFGH-JKL", "abcd efgh jklm", shown: .reformatted))
        XCTAssertFalse(Live.holds("XXXX-XXXX-XXXX", "abcd efgh jklm", shown: .reformatted))
        XCTAssertFalse(Live.holds("", "abcd efgh jklm", shown: .reformatted))
        XCTAssertFalse(Live.holds("-", "--", shown: .reformatted))
    }

    func testPasteWaitsForAFieldThatTakesNoTapsAndLongPressesAFocusedOne() {
        // #1082: a tap on a web field still laying out lands on nothing, and a
        // second tap on a focused web field may only move the caret.
        XCTAssertEqual(Live.pasteTouch(hittable: false, focused: false), .wait)
        XCTAssertEqual(Live.pasteTouch(hittable: false, focused: true), .wait)
        XCTAssertEqual(Live.pasteTouch(hittable: true, focused: false), .tap)
        XCTAssertEqual(Live.pasteTouch(hittable: true, focused: true), .press)
    }

    func testPasteMenuFailureSaysHowTheFieldWasInTheFormTheRetryReads() {
        // The same lines `run-live-proof.test.mjs` feeds `microsoft_side`
        // (#1082): a change here changes what the retry matches.
        XCTAssertEqual(
            Live.pasteMenuMissing("the UPN field", hittable: false, focused: false),
            "the Paste menu did not appear on the UPN field within 20 s (the field: hittable no, keyboard focus no)"
        )
        XCTAssertEqual(
            Live.pasteMenuMissing("the password field", hittable: true, focused: true),
            "the Paste menu did not appear on the password field within 20 s (the field: hittable yes, keyboard focus yes)"
        )
        XCTAssertEqual(
            Live.pasteMenuMissing("the code field", hittable: true, focused: false),
            "the Paste menu did not appear on the code field within 20 s (the field: hittable yes, keyboard focus no)"
        )
    }

    func testAFieldShowingItsPlaceholderIsEmpty() {
        XCTAssertTrue(Live.isEmpty(nil, placeholder: nil))
        XCTAssertTrue(Live.isEmpty("", placeholder: "Email, phone, or Skype"))
        XCTAssertTrue(Live.isEmpty("Email, phone, or Skype", placeholder: "Email, phone, or Skype"))
        XCTAssertFalse(Live.isEmpty("someone", placeholder: "Email, phone, or Skype"))
    }

    func testInputsNameEveryMissingVariableAndNoValue() {
        let password = "hunter2-not-real"
        guard case .failure(let error) = LiveInputs.read(["MEATGEEK_LIVE_PASSWORD": password]) else {
            return XCTFail("inputs with four variables missing were accepted")
        }
        XCTAssertEqual(
            error.missing,
            ["MEATGEEK_LIVE_UPN", "MEATGEEK_LIVE_TOTP_SECRET", "MEATGEEK_LIVE_DEVICE_ID", "MEATGEEK_LIVE_CLAIM_CODE"]
        )
        for name in error.missing {
            XCTAssertTrue(error.description.contains(name), name)
        }
        XCTAssertFalse(error.description.contains(password))
    }

    func testInputsWithNothingSetNameAllFive() {
        guard case .failure(let error) = LiveInputs.read([:]) else {
            return XCTFail("empty inputs were accepted")
        }
        XCTAssertEqual(error.missing, LiveInputs.required)
    }

    func testInputsRefuseAnUnusableSecretOrClaimCodeWithoutQuotingThem() {
        var env = Self.complete
        env["MEATGEEK_LIVE_TOTP_SECRET"] = "not base32!"
        env["MEATGEEK_LIVE_CLAIM_CODE"] = "ABCD-EFGH"
        guard case .failure(let error) = LiveInputs.read(env) else {
            return XCTFail("an unusable secret and claim code were accepted")
        }
        XCTAssertEqual(error.missing, [])
        XCTAssertEqual(error.problems.count, 2)
        XCTAssertFalse(error.description.contains("not base32!"))
        XCTAssertFalse(error.description.contains("ABCD-EFGH"))
    }

    /// #879: the handshake directory is optional; empty is absent.
    func testInputsReadTheHandshakeDirectoryWhenSet() throws {
        XCTAssertNil(try LiveInputs.read(Self.complete).get().handshakeDir)
        var with = Self.complete
        with[LiveInputs.handshakeDirKey] = " /tmp/live-handshake "
        XCTAssertEqual(try LiveInputs.read(with).get().handshakeDir, "/tmp/live-handshake")
        with[LiveInputs.handshakeDirKey] = "  "
        XCTAssertNil(try LiveInputs.read(with).get().handshakeDir)
    }

    /// #879: the chart's lowest Smoker, from `ChartSeries.summary`.
    func testLowestSmokerReadsTheChartSummary() {
        let summary = "Smoker, Food 1; 40 points; latest Smoker 226 °F, Food 1 151 °F; lowest Smoker 150 °F"
        XCTAssertEqual(BackgroundHandshake.lowestSmoker(in: summary), 150)
        XCTAssertEqual(BackgroundHandshake.lowestSmoker(in: "Smoker; 1 point; latest Smoker 221.5 °F; lowest Smoker 221.5 °F"), 221.5)
        XCTAssertNil(BackgroundHandshake.lowestSmoker(in: "Food 1; 1 point; latest Food 1 140 °F"))
        XCTAssertNil(BackgroundHandshake.lowestSmoker(in: nil))
        XCTAssertEqual(Proof.degrees(150), "150")
        XCTAssertEqual(Proof.degrees(221.5), "221.5")
    }

    /// #879: the runner's answer; `failed` wins over a `sent` beside it.
    func testHandshakeAnswerPrefersFailed() {
        XCTAssertNil(BackgroundHandshake.answer(sent: nil, failed: nil))
        XCTAssertEqual(BackgroundHandshake.answer(sent: "2026-12-11T04:30:01.800Z\n", failed: nil), .sent("2026-12-11T04:30:01.800Z"))
        XCTAssertEqual(BackgroundHandshake.answer(sent: "x", failed: "simdevice exited 1\n"), .failed("simdevice exited 1"))
    }

    /// #881: the live badge as `ConnectionText` writes it, its age as
    /// `DurationText` does.
    func testLiveBadgeTextReadsTheStateAndTheReadingsAge() {
        XCTAssertEqual(LiveBadgeText.parse("Live · last Reading 4 s ago"), LiveBadgeText.Parsed(word: "Live", ageSeconds: 4))
        XCTAssertEqual(LiveBadgeText.parse("Online · last Reading 1 min 40 s ago"), LiveBadgeText.Parsed(word: "Online", ageSeconds: 100))
        XCTAssertEqual(LiveBadgeText.parse("Offline · last Reading 2 h 5 min ago"), LiveBadgeText.Parsed(word: "Offline", ageSeconds: 7500))
        XCTAssertEqual(LiveBadgeText.parse("Status unknown · last Reading 1 min 31 s ago")?.word, "Status unknown")
        XCTAssertEqual(LiveBadgeText.parse("Online · last Reading 0 s ago")?.leftLive, true)
        XCTAssertEqual(LiveBadgeText.parse("Offline · last Reading 3 min 0 s ago")?.leftLive, true)
        XCTAssertEqual(LiveBadgeText.parse("Live · last Reading 4 s ago")?.leftLive, false)
        XCTAssertEqual(LiveBadgeText.parse("Status unknown · last Reading 4 s ago")?.leftLive, false)
        for label in [
            "Online · no Readings yet", "Connecting…", "Reconnecting…", "Sign in again", "Status unknown",
            "Online · last Reading 4 s", "Online · last Reading four s ago", "Online · last Reading 4 ago",
            "Waiting · last Reading 4 s ago", "Online · last Reading 1 min 40 ago",
        ] {
            XCTAssertNil(LiveBadgeText.parse(label), label)
        }
    }

    /// #881: step 7's failure says what the badge last read and why it fails.
    func testLiveBadgeTextNamesWhyThePanelDidNotLeaveLive() {
        XCTAssertEqual(LiveBadgeText.notLeft(nil), "no live badge in view")
        XCTAssertEqual(
            LiveBadgeText.notLeft("Live · last Reading 2 min 30 s ago"),
            "the live badge reads \"Live · last Reading 2 min 30 s ago\": it never left Live "
                + "(a Reading still arrived, or the Device's reading interval is over 30 s)"
        )
        XCTAssertEqual(
            LiveBadgeText.notLeft("Status unknown · last Reading 2 min 30 s ago"),
            "the live badge reads \"Status unknown · last Reading 2 min 30 s ago\": "
                + "it left Live, but no re-read of GET /devices said Online or Offline"
        )
        XCTAssertEqual(
            LiveBadgeText.notLeft("Reconnecting…"),
            "the live badge reads \"Reconnecting…\": not Online or Offline with the Reading's age"
        )
    }

    /// #881: step 7's wait fits the issue's two minutes, after step 6's
    /// rollup wait, and covers the Live window at the default 30 s reading
    /// interval and one 30 s re-read. #957: the window is the contract's
    /// `LiveWindowIntervals`, read from the app's bundled spec.
    func testStep7sWaitCoversTheLiveWindowAndOneReread() throws {
        let window = try XCTUnwrap(ContractLiveWindow.intervals(), "the bundled spec has no LiveWindowIntervals value")
        XCTAssertGreaterThanOrEqual(LiveBound.leftLive, TimeInterval(window * 30 + 30))
        XCTAssertLessThan(LiveBound.leftLive - LiveBound.rollup, 120)
    }

    /// #957: the reader finds the one value under `LiveWindowIntervals`, and
    /// nothing when the schema is missing.
    func testContractLiveWindowReadsTheSchemasOneValue() {
        let spec = """
            components:
              schemas:
                DeviceState:
                  enum:
                    - live
                LiveWindowIntervals:
                  type: integer
                  description: |
                    the Live window
                  enum:
                    - 4
                DeviceLiveness:
                  type: object
            """
        XCTAssertEqual(ContractLiveWindow.intervals(in: spec), 4)
        XCTAssertNil(ContractLiveWindow.intervals(in: "components:\n  schemas:\n    DeviceState:\n      enum:\n        - live\n"))
    }

    func testInputsReadAClaimCodeOrAlreadyClaimed() throws {
        let inputs = try LiveInputs.read(Self.complete).get()
        XCTAssertEqual(inputs.claim, .code("ABCD-EFGH-JKMN"))
        XCTAssertEqual(inputs.runID, "42")
        var claimed = Self.complete
        claimed["MEATGEEK_LIVE_CLAIM_CODE"] = LiveInputs.alreadyClaimed
        claimed["MEATGEEK_LIVE_RUN_ID"] = nil
        let already = try LiveInputs.read(claimed).get()
        XCTAssertEqual(already.claim, .alreadyClaimed)
        XCTAssertFalse(already.runID.isEmpty)
    }

    /// #469: an element already on screen takes no swipe.
    func testRevealSwipesNotAtAllWhenTheElementShows() {
        var swipes = 0
        XCTAssertEqual(LiveScroll.reveal(limit: 5, shows: { true }, swipe: { swipes += 1 }), 0)
        XCTAssertEqual(swipes, 0)
    }

    /// #469: a leftover cook's status, below its live panel and chart, shows
    /// after two swipes: it stops there and says how many it made.
    func testRevealSwipesUntilTheElementShows() {
        var swipes = 0
        XCTAssertEqual(LiveScroll.reveal(limit: 5, shows: { swipes >= 2 }, swipe: { swipes += 1 }), 2)
        XCTAssertEqual(swipes, 2)
    }

    /// One that never shows takes `limit` swipes and no more.
    func testRevealStopsAtTheLimit() {
        var swipes = 0
        XCTAssertEqual(LiveScroll.reveal(limit: 3, shows: { false }, swipe: { swipes += 1 }), 3)
        XCTAssertEqual(swipes, 3)
    }

    /// #469: the leftover cook's status showed on the first look, then left
    /// the hierarchy as the chart loaded above it. The wait swipes up while
    /// it is gone and finds it again, after the alert check of each look.
    func testAScrollingWaitSwipesBackToARowThatLeftTheHierarchy() {
        let clock = FakeClock()
        var events: [String] = []
        var inView = false
        var looks = 0
        let (found, swipes) = LiveScroll.find(
            by: Date(timeIntervalSince1970: 30), limit: 5, now: { clock.now }, sleep: clock.advance,
            clearing: { events.append("clear") }, scroll: { !inView },
            swipe: {
                events.append("swipe")
                inView = events.filter { $0 == "swipe" }.count == 2
            }
        ) { () -> String? in
            looks += 1
            return inView ? "Status, Active" : nil
        }
        XCTAssertEqual(found, "Status, Active")
        XCTAssertEqual(swipes, 2)
        XCTAssertEqual(events, ["clear", "swipe", "clear", "swipe"])
        XCTAssertEqual(looks, 3)
    }

    /// A screen with nothing to scroll past (no live panel) is never swiped:
    /// the wait runs to its deadline and finds nothing.
    func testAScrollingWaitSwipesNotWhileScrollDoesNotHold() {
        let clock = FakeClock()
        var swiped = 0
        let (found, swipes): (Int?, Int) = LiveScroll.find(
            by: Date(timeIntervalSince1970: 1), limit: 5, now: { clock.now }, sleep: clock.advance,
            clearing: {}, scroll: { false }, swipe: { swiped += 1 }
        ) { nil }
        XCTAssertNil(found)
        XCTAssertEqual(swipes, 0)
        XCTAssertEqual(swiped, 0)
    }

    /// A row that never shows takes `limit` swipes in the whole wait, then
    /// the wait goes on looking to its deadline without swiping.
    func testAScrollingWaitSwipesAtMostItsLimit() {
        let clock = FakeClock()
        var swiped = 0
        let (found, swipes): (Int?, Int) = LiveScroll.find(
            by: Date(timeIntervalSince1970: 30), limit: 3, now: { clock.now }, sleep: clock.advance,
            clearing: {}, scroll: { true }, swipe: { swiped += 1 }
        ) { nil }
        XCTAssertNil(found)
        XCTAssertEqual(swipes, 3)
        XCTAssertEqual(swiped, 3)
        XCTAssertEqual(clock.seconds, 30, "it looked on to the deadline")
    }

    /// A fake clock for `LivePoll`: time moves only when a look or a sleep
    /// moves it.
    final class FakeClock {
        var now = Date(timeIntervalSince1970: 0)
        var seconds: TimeInterval { now.timeIntervalSince1970 }
        func advance(_ by: TimeInterval) { now = now.addingTimeInterval(by) }
    }

    /// Deploy Dev App 45465463113: one sweep of the "second factor" outcomes
    /// took 47 s, as XCUITest hung on a page being replaced. The look that
    /// started before the 30 s deadline is not the last: the next one, on the
    /// settled page, finds it.
    func testAPollLooksAgainAfterALookThatRanPastTheDeadline() {
        let clock = FakeClock()
        var looks: [TimeInterval] = []
        let found = LivePoll.find(by: Date(timeIntervalSince1970: 30), now: { clock.now }, sleep: clock.advance) { () -> String? in
            looks.append(clock.seconds)
            if looks.count == 1 {
                clock.advance(47)
                return nil
            }
            return "stay signed in"
        }
        XCTAssertEqual(found, "stay signed in")
        XCTAssertEqual(looks, [0, 47.25])
    }

    /// It fails only after a look that started at or after the deadline found
    /// nothing, and looks no more after that.
    func testAPollFailsAfterOneLookStartedAtTheDeadline() {
        let clock = FakeClock()
        var looks: [TimeInterval] = []
        let slow: Int? = LivePoll.find(by: Date(timeIntervalSince1970: 30), now: { clock.now }, sleep: clock.advance) {
            looks.append(clock.seconds)
            clock.advance(47)
            return nil
        }
        XCTAssertNil(slow)
        XCTAssertEqual(looks, [0, 47.25])

        let fast = FakeClock()
        var fastLooks: [TimeInterval] = []
        let held = LivePoll.holds(by: Date(timeIntervalSince1970: 1), now: { fast.now }, sleep: fast.advance) {
            fastLooks.append(fast.seconds)
            return false
        }
        XCTAssertFalse(held)
        XCTAssertEqual(fastLooks, [0, 0.25, 0.5, 0.75, 1], "every 0.25 s, the last at the deadline")
    }

    /// #461: the notification prompt came up right after Start, over the
    /// cook screen step 4 waited for, and the step failed at 30 s. A look
    /// that finds nothing now clears what is over the app and the wait goes
    /// on to the same deadline.
    func testAPollClearsAnInterruptionAndKeepsLookingToTheSameDeadline() {
        let clock = FakeClock()
        var looks: [TimeInterval] = []
        var cleared: [TimeInterval] = []
        var alertUp = false
        let found = LivePoll.find(
            by: Date(timeIntervalSince1970: 30), now: { clock.now }, sleep: clock.advance,
            clearing: {
                guard alertUp else { return }
                cleared.append(clock.seconds)
                alertUp = false
            }
        ) { () -> String? in
            looks.append(clock.seconds)
            if looks.count == 2 { alertUp = true }
            return alertUp || looks.count < 4 ? nil : "the cook screen"
        }
        XCTAssertEqual(found, "the cook screen")
        XCTAssertEqual(looks, [0, 0.25, 0.5, 0.75])
        XCTAssertEqual(cleared, [0.25], "cleared once, after the look it hid")

        let late = FakeClock()
        var clears = 0
        let none: Int? = LivePoll.find(
            by: Date(timeIntervalSince1970: 1), now: { late.now }, sleep: late.advance, clearing: { clears += 1 }
        ) { nil }
        XCTAssertNil(none, "clearing does not move the deadline")
        XCTAssertEqual(clears, 4, "after each look but the one at the deadline")
    }

    /// A look that finds its outcome returns it without clearing, and an
    /// interruption that cannot be cleared ends the wait with its error.
    func testAPollClearsOnlyAfterALookFoundNothingAndStopsWhenClearingFails() throws {
        let clock = FakeClock()
        var clears = 0
        let found = LivePoll.find(
            by: Date(timeIntervalSince1970: 30), now: { clock.now }, sleep: clock.advance, clearing: { clears += 1 }
        ) { "the cook screen" }
        XCTAssertEqual(found, "the cook screen")
        XCTAssertEqual(clears, 0)

        var looks = 0
        XCTAssertThrowsError(
            try LivePoll.find(
                by: Date(timeIntervalSince1970: 30), now: { clock.now }, sleep: clock.advance,
                clearing: { throw LiveFailure("a system alert with no Allow button") }
            ) { () -> Int? in
                looks += 1
                return nil
            }
        ) { XCTAssertEqual("\($0)", "a system alert with no Allow button") }
        XCTAssertEqual(looks, 1)
    }

    /// #899: step 6b's wait between looks lets the main run loop deliver what
    /// is queued on it, as XCTest delivers an app's state change; a
    /// `Thread.sleep` there left `app.state` at `.runningForeground`.
    func testTurningRunLoopDeliversWhatIsQueuedOnIt() {
        var delivered = false
        RunLoop.current.perform { delivered = true }
        LivePoll.turningRunLoop(0)
        XCTAssertTrue(delivered)
    }

    /// #978, #1003: step 6b's Home press at times does nothing, and once
    /// Springboard's activation did nothing either. Each escalation is
    /// offered in order at its time, once the one before it acted, and the
    /// wait fails only when none moved the app.
    func testStep6bEscalatesInOrderAtEachThirdOfItsBound() {
        let clock = FakeClock()
        var escalations: [String] = []
        var looks = 0
        let (held, escalatedAfter) = LivePoll.holds(
            by: Date(timeIntervalSince1970: 15),
            escalatingAt: [Date(timeIntervalSince1970: 5), Date(timeIntervalSince1970: 10)],
            from: Date(timeIntervalSince1970: 0), now: { clock.now }, sleep: clock.advance,
            escalate: { index, after in
                escalations.append("\(index)@\(after)")
                return true
            }
        ) {
            looks += 1
            return false
        }
        XCTAssertFalse(held)
        XCTAssertEqual(escalations, ["0@5.0", "1@10.0"])
        XCTAssertEqual(escalatedAfter, [5, 10])
        XCTAssertEqual(looks, 61)
    }

    func testStep6bEscalatesNotAtAllWhenTheFirstHomeMovesTheApp() {
        let clock = FakeClock()
        var escalations = 0
        let (held, escalatedAfter) = LivePoll.holds(
            by: Date(timeIntervalSince1970: 15),
            escalatingAt: [Date(timeIntervalSince1970: 5), Date(timeIntervalSince1970: 10)],
            from: Date(timeIntervalSince1970: 0), now: { clock.now }, sleep: clock.advance,
            escalate: { _, _ in
                escalations += 1
                return true
            }
        ) { clock.seconds >= 2 }
        XCTAssertTrue(held)
        XCTAssertEqual(escalatedAfter, [])
        XCTAssertEqual(escalations, 0)
        XCTAssertEqual(
            Proof.reachedBackground([Proof.Attempt(how: "Home", state: "runningBackgroundSuspended")]),
            "PASS 6b. the app reached the background: the first Home moved it to runningBackgroundSuspended"
        )
    }

    /// #1003: Home and Springboard leave the app in the foreground (as on
    /// the `macos-26` runner); opening Settings moves it, and the PASS line
    /// says so.
    func testStep6bPassesWhenSettingsMovesTheAppAfterHomeAndSpringboardDidNot() {
        let clock = FakeClock()
        var opened: [String] = []
        var settingsAt: TimeInterval?
        var tries = Proof.BackgroundTries()
        let home = Date(timeIntervalSince1970: 0)
        let (held, escalatedAfter) = LivePoll.holds(
            by: home.addingTimeInterval(LiveBound.background),
            escalatingAt: Proof.BackgroundTries.escalations(from: home, bound: LiveBound.background),
            from: home, now: { clock.now }, sleep: clock.advance,
            escalate: { index, after in
                tries.escape(index, after: after) { escape, _ in
                    opened.append(escape.bundleID)
                    if escape == .settings { settingsAt = clock.seconds }
                }
            }
        ) {
            let away = settingsAt.map { clock.seconds >= $0 + 1 } ?? false
            tries.read(away ? "runningBackground" : "runningForeground")
            return away
        }
        XCTAssertTrue(held)
        XCTAssertEqual(opened, ["com.apple.springboard", "com.apple.Preferences"])
        XCTAssertEqual(escalatedAfter, [5, 10])
        XCTAssertEqual(
            Proof.reachedBackground(tries.attempts),
            "PASS 6b. the app reached the background: Settings opened after 10.0 s moved it to runningBackground"
        )
    }

    /// #978: an escape is tried only for an app still read as
    /// `runningForeground`; a declined escalation is offered again at the
    /// next look, and the next one waits for it to act.
    func testStep6bEscalatesOnlyWhileTheAppIsStillInTheForeground() {
        let clock = FakeClock()
        var offered: [String] = []
        let (held, escalatedAfter) = LivePoll.holds(
            by: Date(timeIntervalSince1970: 15),
            escalatingAt: [Date(timeIntervalSince1970: 5), Date(timeIntervalSince1970: 6)],
            from: Date(timeIntervalSince1970: 0), now: { clock.now }, sleep: clock.advance,
            escalate: { index, after in
                offered.append("\(index)@\(after)")
                return Proof.stillForeground(clock.seconds >= 6.5 ? "runningForeground" : "notRunning")
            }
        ) { false }
        XCTAssertFalse(held)
        XCTAssertEqual(offered, ["0@5.0", "0@5.25", "0@5.5", "0@5.75", "0@6.0", "0@6.25", "0@6.5", "1@6.75"])
        XCTAssertEqual(escalatedAfter, [6.5, 6.75])
        XCTAssertTrue(Proof.stillForeground(Proof.name(.runningForeground)))
        XCTAssertFalse(Proof.stillForeground(Proof.name(.runningBackground)))
        XCTAssertFalse(Proof.stillForeground(Proof.name(.notRunning)))

        // Step 6b's own tries: nothing opens before a state is read, nor for
        // a state on its way out; a foreground read opens the next escape.
        var tries = Proof.BackgroundTries()
        var opened: [Proof.Escape] = []
        XCTAssertFalse(tries.escape(0, after: 5) { escape, _ in opened.append(escape) })
        tries.read(Proof.name(.runningBackgroundSuspended))
        XCTAssertFalse(tries.escape(0, after: 5.25) { escape, _ in opened.append(escape) })
        tries.read(Proof.name(.runningForeground))
        XCTAssertTrue(tries.escape(0, after: 5.5) { escape, _ in opened.append(escape) })
        XCTAssertEqual(opened, [.springboard])
        XCTAssertEqual(
            tries.attempts,
            [
                Proof.Attempt(how: "Home", state: "runningForeground"),
                Proof.Attempt(how: "Springboard activated after 5.5 s", state: ""),
            ]
        )
    }

    /// #1003: step 6b's FAIL line names each try and the state after it.
    func testStep6bsFailureNamesEachTryAndTheStateAfterIt() {
        XCTAssertEqual(
            Proof.notInBackground([
                Proof.Attempt(how: "Home", state: "runningForeground"),
                Proof.Attempt(how: Proof.Escape.springboard.attempt(after: 5.1), state: "runningForeground"),
                Proof.Attempt(how: Proof.Escape.settings.attempt(after: 10), state: ""),
            ]),
            "6b. the app is not in the background 15 s after Home (attempts: Home → runningForeground; "
                + "Springboard activated after 5.1 s → runningForeground; Settings opened after 10.0 s → no state read)"
        )
    }

    /// #960: step 6d's chart shows the burst on the third pull to refresh:
    /// the wait pulls about every 10 s, looks between pulls, and ends there.
    func testStep6dFindsTheBurstOnTheThirdRefresh() {
        let clock = FakeClock()
        var refreshedAt: [TimeInterval] = []
        let outcome = LiveRefresh.find(
            by: Date(timeIntervalSince1970: 150), now: { clock.now }, sleep: clock.advance,
            refresh: { refreshedAt.append(clock.seconds) }
        ) { () -> Double? in
            // As step 6d's look: the lowest Smoker only once it is the burst's.
            let lowest = refreshedAt.count >= 3 ? 150 : 221.7
            return lowest <= BackgroundHandshake.burstSmoker ? lowest : nil
        }
        XCTAssertEqual(outcome.found, 150)
        XCTAssertEqual(outcome.refreshes, 3)
        XCTAssertEqual(refreshedAt, [0, 10, 20])
        XCTAssertEqual(outcome.waited, 20.25, "one look after the third pull")
    }

    /// #960: a chart that never shows the burst fails at the cap, with the
    /// time waited and the pulls to refresh in its message.
    func testStep6dFailsWithTheTimeWaitedWhenTheChartNeverShowsTheBurst() {
        let clock = FakeClock()
        clock.advance(65)
        let outcome: LiveRefresh.Outcome<Double> = LiveRefresh.find(
            by: Date(timeIntervalSince1970: LiveBound.rollupCap), now: { clock.now }, sleep: clock.advance,
            refresh: {}
        ) { nil }
        XCTAssertNil(outcome.found)
        XCTAssertEqual(outcome.refreshes, 9, "every 10 s from 65 s to 150 s")
        XCTAssertEqual(outcome.waited, 85)
        XCTAssertEqual(
            Proof.rollupMissed(
                shown: "221.7 °F", waited: outcome.waited, refreshes: outcome.refreshes, unanswered: []
            ),
            "6d. back from the background, the chart's lowest Smoker stayed 221.7 °F for 30 s, not the burst's "
                + "150 °F: a pull to refresh did not show it either, so the stored chart did not hold the burst "
                + "150 s after it was sent (the rollup's lag, not the app); waited 85 s more, 9 pull(s) to refresh"
        )
    }

    /// #1036: run 50265033818 failed 6d blaming the rollup while no request
    /// reached the API (App Insights: every host stopped at 09:43:22 UTC, the
    /// next HTTP request 09:50:45; the rollup ran twice a minute). The app's
    /// requests that waited 5 s or more with no answer are noted, each once.
    func testStep6dNotesTheRequestsThatGotNoAnswer() {
        let waiting = [
            "GET /cooks/c1/chart sent 12.3 s ago, token after 0.0 s, no answer",
            "POST /negotiate sent 6.8 s ago, token after 0.0 s, no answer",
            "POST /negotiate sent 6.8 s ago, token after 0.0 s, no answer",
            "GET /cooks/c1 sent 0.4 s ago, token after 0.0 s, no answer",
            "POST /negotiate sent 2.0 s ago, no access token yet",
            "GET /devices sent 5.0 s ago, token after 0.0 s, no answer",
            "GET /users/me sent 9.0 s ago, no access token yet",
        ].joined(separator: "\n")
        XCTAssertEqual(Unanswered.requests(in: waiting), ["GET /cooks/c1/chart", "POST /negotiate", "GET /devices"])
        XCTAssertEqual(Unanswered.requests(in: nil), [])
        XCTAssertEqual(
            Unanswered.adding(["POST /negotiate", "GET /cooks/c1"], to: ["POST /negotiate"]),
            ["POST /negotiate", "GET /cooks/c1"]
        )
    }

    /// #1036: with requests that got no answer, 6d's miss says the API did
    /// not answer, not the rollup's lag.
    func testStep6dBlamesTheAPINotTheRollupWhenRequestsGotNoAnswer() {
        XCTAssertEqual(
            Proof.rollupMissed(
                shown: "221 °F", waited: 89, refreshes: 9, unanswered: ["GET /cooks/c1/chart", "POST /negotiate"]
            ),
            "6d. back from the background, the chart's lowest Smoker stayed 221 °F for 30 s, not the burst's "
                + "150 °F: a pull to refresh did not show it either, and the app's requests got no answer meanwhile "
                + "(GET /cooks/c1/chart; POST /negotiate), so the API did not answer, not the rollup's lag; "
                + "waited 89 s more, 9 pull(s) to refresh"
        )
    }

    /// #1036 (review): a negotiate with no answer says nothing of the chart
    /// reads, which may have been answered without the burst: the rollup is
    /// still blamed, and the unanswered request is listed.
    func testStep6dStillBlamesTheRollupWhenOnlyANonChartRequestGotNoAnswer() {
        XCTAssertEqual(
            Proof.rollupMissed(shown: "221 °F", waited: 89, refreshes: 9, unanswered: ["POST /negotiate"]),
            "6d. back from the background, the chart's lowest Smoker stayed 221 °F for 30 s, not the burst's "
                + "150 °F: a pull to refresh did not show it either, so the stored chart did not hold the burst "
                + "150 s after it was sent (the rollup's lag, not the app); waited 89 s more, 9 pull(s) to refresh; "
                + "the app's other requests got no answer meanwhile (POST /negotiate)"
        )
    }

    /// #960: the rollup lag goes to the run's summary as a METRIC line.
    func testStep6PrintsTheRollupLag() {
        XCTAssertEqual(
            Proof.rollupLine(seconds: 36.4, refreshes: 0),
            "METRIC rollup: burst on the chart after 36 s (the catch-up read, no pull to refresh)"
        )
        XCTAssertEqual(
            Proof.rollupLine(seconds: 97.6, refreshes: 4),
            "METRIC rollup: burst on the chart after 98 s (4 pull(s) to refresh)"
        )
    }

    /// #960: step 6d's cap leaves step 7 its wait from the same `sent`, and
    /// is longer than the background wait it follows.
    func testStep6dsCapFitsBeforeStep7sBound() {
        XCTAssertGreaterThan(LiveBound.rollupCap, LiveBound.rollup + LiveBound.app)
        XCTAssertLessThanOrEqual(LiveBound.rollupCap, LiveBound.leftLive)
    }

    func testAppStatesAreNamedInStep6bsLog() {
        XCTAssertEqual(Proof.name(.runningForeground), "runningForeground")
        XCTAssertEqual(Proof.name(.runningBackground), "runningBackground")
        XCTAssertEqual(Proof.name(.runningBackgroundSuspended), "runningBackgroundSuspended")
    }

    func testAPollReturnsAtTheFirstLookThatFindsWithoutSleeping() {
        let clock = FakeClock()
        var slept = 0
        let held = LivePoll.holds(by: Date(timeIntervalSince1970: 30), now: { clock.now }, sleep: { _ in slept += 1 }) {
            true
        }
        XCTAssertTrue(held)
        XCTAssertEqual(slept, 0)
    }

    /// A sign-in that does not reach Microsoft's first page says which of the
    /// app's states it was stuck in, so a red run names the cause.
    func testSignInScreenSaysWhereSignInStopped() {
        let spinning = SignInScreen(
            signInButton: false, signingIn: true, appError: nil, alerts: [], webViews: 0, webTextFields: 0
        )
        XCTAssertEqual(spinning.summary, "the app still says \"Signing in…\"; no system alert; no sign-in sheet")
        let untapped = SignInScreen(
            signInButton: true, signingIn: false, appError: nil, alerts: [], webViews: 0, webTextFields: 0
        )
        XCTAssertEqual(
            untapped.summary, "the app's signed-out screen with Sign in with Microsoft; no system alert; no sign-in sheet"
        )
        let loading = SignInScreen(
            signInButton: false, signingIn: true, appError: nil, alerts: ["“MeatGeek” Wants to Use “microsoftonline.com” to Sign In"],
            webViews: 1, webTextFields: 0
        )
        XCTAssertEqual(
            loading.summary,
            "the app still says \"Signing in…\"; the system alert \"“MeatGeek” Wants to Use “microsoftonline.com” to Sign In\";"
                + " a sign-in sheet with no text field yet"
        )
        let failed = SignInScreen(
            signInButton: true, signingIn: false, appError: "Sign-in failed. The request timed out.", alerts: [],
            webViews: 0, webTextFields: 0
        )
        XCTAssertEqual(
            failed.summary, "the app says \"Sign-in failed. The request timed out.\"; no system alert; no sign-in sheet"
        )
        let page = SignInScreen(signInButton: false, signingIn: false, appError: nil, alerts: [], webViews: 1, webTextFields: 1)
        XCTAssertEqual(page.summary, "none of the app's sign-in screens; no system alert; a sign-in sheet with a text field")
    }

    static let complete = [
        "MEATGEEK_LIVE_UPN": "someone@example.test",
        "MEATGEEK_LIVE_PASSWORD": "not-a-real-password",
        "MEATGEEK_LIVE_TOTP_SECRET": "jbsw y3dp ehpk 3pxp",
        "MEATGEEK_LIVE_DEVICE_ID": "sim-device-ios",
        "MEATGEEK_LIVE_CLAIM_CODE": "ABCD-EFGH-JKMN",
        "MEATGEEK_LIVE_RUN_ID": "42",
    ]
}

/// #365: a run that fails after it started its cook stops that cook before it
/// fails; one that never started a cook, or stopped it, leaves the device be.
/// #761: also when XCTest stops the test itself, from a teardown block.
@MainActor
final class LiveCleanupOfflineTests: XCTestCase {
    struct Boom: Error, CustomStringConvertible { let description: String }

    /// What the fake cook and the cleanup's notes went through, read from a
    /// teardown block (which cannot capture a local `var`).
    @MainActor
    final class Seen {
        var cookActive = false
        var stops = 0
        var apiStops = 0
        var notes: [String] = []
        var ranOnAfterTheFailure = false
    }

    static let passed = "PASS cleanup. stop the cook this run left active"

    /// A cleanup of `seen`'s fake cook: a stop that works ends it, through
    /// the app (`stop`) or, once that throws, through the API (`api`).
    func fakeCleanup(
        _ seen: Seen, stop: @escaping () throws -> Void = {},
        api: @escaping () throws -> String = { throw Boom(description: "GET /cooks: no answer within 30 s") }
    ) -> LiveCleanup {
        LiveCleanup(
            cookActive: { seen.cookActive },
            stop: {
                seen.stops += 1
                try stop()
                seen.cookActive = false
            },
            stopThroughAPI: {
                seen.apiStops += 1
                let done = try api()
                seen.cookActive = false
                return done
            },
            note: { seen.notes.append($0) }
        )
    }

    /// `check` runs after every teardown block registered after it: teardown
    /// blocks run last in, first out. Once a failure has stopped the test, a
    /// teardown block's failure counts only with `continueAfterFailure` true:
    /// with it false, XCTest drops the failure and the test passes.
    func afterTeardown(_ check: @escaping @Sendable @MainActor () -> Void) {
        addTeardownBlock { [weak self] in
            self?.continueAfterFailure = true
            check()
        }
    }

    func testAFailureAfterStartStopsTheCookOnceAndStillFailsWithTheStepsError() {
        let seen = Seen()
        // A cook still active at the teardown would be stopped twice.
        let stillActive = LiveCleanup(
            cookActive: { true }, stop: { seen.stops += 1 },
            stopThroughAPI: {
                seen.apiStops += 1
                return "stopped"
            },
            note: { seen.notes.append($0) })
        afterTeardown {
            XCTAssertEqual(seen.stops, 1, "the teardown stopped it again")
            XCTAssertEqual(seen.apiStops, 0, "the API stopped a cook the app had stopped")
            XCTAssertEqual(seen.notes, [Self.passed])
        }
        stillActive.stopOnTeardown(of: self)
        XCTAssertThrowsError(
            try stillActive.run { throw Boom(description: "no pushed reading") }
        ) { error in XCTAssertEqual((error as? Boom)?.description, "no pushed reading") }
        XCTAssertEqual(seen.stops, 1)
        XCTAssertEqual(seen.notes, [Self.passed])
    }

    func testAFailedCleanupIsReportedOnceAndTheStepsErrorIsKept() {
        let seen = Seen()
        seen.cookActive = true
        let failing = fakeCleanup(seen, stop: { throw Boom(description: "no Stop cook") })
        afterTeardown {
            XCTAssertEqual(seen.stops, 1, "the teardown tried again after a FAIL line")
        }
        failing.stopOnTeardown(of: self)
        XCTAssertThrowsError(
            try failing.run { throw Boom(description: "no pushed reading") }
        ) { error in XCTAssertEqual((error as? Boom)?.description, "no pushed reading") }
        XCTAssertEqual(seen.apiStops, 1)
        XCTAssertEqual(seen.notes, [
            "FAIL cleanup. stop the cook this run left active: no Stop cook; through the API: GET /cooks: no answer within 30 s",
        ])
    }

    /// #1074: runs 50265033818 and 50469927636. The app's stop got no answer
    /// from the API; the runner's own calls stop the cook, and the run still
    /// fails with its step's error.
    func testWhenTheAppsStopFailsTheAPIStopsTheCook() {
        let seen = Seen()
        seen.cookActive = true
        let cleanup = fakeCleanup(
            seen,
            stop: { throw Boom(description: "stopping the cook failed: Stopping the cook got no answer") },
            api: { "stopped cook-1 on ios-device" }
        )
        afterTeardown {
            XCTAssertEqual(seen.stops, 1, "the teardown tried again after a PASS line")
            XCTAssertEqual(seen.apiStops, 1, "the teardown stopped through the API again after a PASS line")
        }
        cleanup.stopOnTeardown(of: self)
        XCTAssertThrowsError(
            try cleanup.run { throw Boom(description: "6. back from the background") }
        ) { error in XCTAssertEqual((error as? Boom)?.description, "6. back from the background") }
        XCTAssertFalse(seen.cookActive)
        XCTAssertEqual(seen.notes, [
            "PASS cleanup. stop the cook this run left active, through the API (stopped cook-1 on ios-device)"
                + " after the app's stop failed: stopping the cook failed: Stopping the cook got no answer",
        ])
    }

    /// #1074: the API fallback tries `LiveAPI.cleanupAttempts` times, stops
    /// at the first that answers, and names every attempt when none does.
    func testTheRetryStopsAtTheFirstAnswer() throws {
        var calls = 0
        let done = try LiveRetry.attempts(3) { () throws -> String in
            calls += 1
            if calls < 2 { throw LiveFailure("no answer") }
            return "stopped"
        }
        XCTAssertEqual(done, "stopped")
        XCTAssertEqual(calls, 2)
    }

    func testTheRetryNamesEveryAttemptWhenNoneAnswers() {
        var calls = 0
        XCTAssertThrowsError(try LiveRetry.attempts(LiveAPI.cleanupAttempts) { () throws -> String in
            calls += 1
            throw LiveFailure("no answer \(calls)")
        }) { error in
            XCTAssertEqual("\(error)", "Attempt 1: no answer 1. Attempt 2: no answer 2. Attempt 3: no answer 3")
        }
        XCTAssertEqual(calls, 3)
    }

    func testAFailureBeforeStartStopsNothing() {
        let seen = Seen()
        afterTeardown { XCTAssertEqual(seen.stops, 0) }
        let cleanup = fakeCleanup(seen)
        cleanup.stopOnTeardown(of: self)
        XCTAssertThrowsError(try cleanup.run { throw Boom(description: "sign-in") })
        XCTAssertEqual(seen.stops, 0)
    }

    /// Step 6 stopped the cook: neither the run nor the teardown stops it again.
    func testAPassingRunStopsNothingMore() throws {
        let seen = Seen()
        afterTeardown {
            XCTAssertEqual(seen.stops, 0)
            XCTAssertEqual(seen.notes, [])
        }
        let cleanup = fakeCleanup(seen)
        cleanup.stopOnTeardown(of: self)
        try cleanup.run {
            seen.cookActive = true
            seen.cookActive = false
        }
    }

    /// #761: run 47305804845's tap on a row the List had dropped. XCTest
    /// recorded the failure and, `continueAfterFailure` being false, stopped
    /// the test there, so `run`'s `catch` never ran; the teardown stops the
    /// cook. The failure here is a real one that stops the test: the
    /// expected-failure matcher takes only it, so the checks after the
    /// teardown still fail the test if they fail.
    func testAFailureXCTestStopsTheTestAtStillStopsTheCookFromTheTeardown() throws {
        continueAfterFailure = false
        let seen = Seen()
        afterTeardown {
            XCTAssertFalse(seen.ranOnAfterTheFailure, "XCTest did not stop the test at the failure")
            XCTAssertEqual(seen.stops, 1)
            XCTAssertFalse(seen.cookActive)
            XCTAssertEqual(seen.notes, [Self.passed])
        }
        let cleanup = fakeCleanup(seen)
        cleanup.stopOnTeardown(of: self)
        let halt = "stand-in: the cook's status row left the hierarchy before the tap"
        XCTExpectFailure("the failure that stops the test", issueMatcher: { $0.compactDescription.contains(halt) })
        try cleanup.run {
            seen.cookActive = true
            XCTFail(halt)
            seen.ranOnAfterTheFailure = true
        }
        seen.ranOnAfterTheFailure = true
    }

    /// In the teardown the test has failed already: a failure the stop
    /// records (Stop cook no longer in the hierarchy) does not end the
    /// cleanup before its FAIL line.
    func testATeardownCleanupReportsPastAFailureItsStopRecords() throws {
        continueAfterFailure = false
        let seen = Seen()
        let lost = "stand-in: the Stop cook row left the hierarchy before the tap"
        let halt = "stand-in: the cook's status row left the hierarchy before the tap"
        afterTeardown {
            XCTAssertEqual(seen.notes, [
                "FAIL cleanup. stop the cook this run left active: the stop confirmation did not appear;"
                    + " through the API: GET /cooks: no answer within 30 s",
            ])
        }
        let cleanup = fakeCleanup(seen, stop: {
            XCTFail(lost)
            throw LiveFailure("the stop confirmation did not appear")
        })
        cleanup.stopOnTeardown(of: self)
        XCTExpectFailure("the failure that stops the test, and the stop's", issueMatcher: {
            $0.compactDescription.contains(halt) || $0.compactDescription.contains(lost)
        })
        try cleanup.run {
            seen.cookActive = true
            XCTFail(halt)
        }
    }
}

/// #1074: the cleanup's API stop (`LiveAPI.stopActiveCooks`) against a stub
/// URLProtocol: the calls it makes, what it reads from them, and its retry on
/// a fresh session.
final class LiveAPIStopOfflineTests: XCTestCase {
    /// Answers each request from `answers` in order and records it.
    final class Stub: URLProtocol, @unchecked Sendable {
        nonisolated(unsafe) static var answers: [(status: Int, body: String)] = []
        nonisolated(unsafe) static var seen: [String] = []
        private static let lock = NSLock()

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}
        override func startLoading() {
            Self.lock.lock()
            let url = request.url
            Self.seen.append("\(request.httpMethod ?? "?") \(url?.path ?? "")\(url?.query.map { "?\($0)" } ?? "")"
                + " \(request.value(forHTTPHeaderField: "Authorization") ?? "no token")")
            let answer = Self.answers.isEmpty ? (status: 500, body: "{}") : Self.answers.removeFirst()
            Self.lock.unlock()
            guard let url, let response = HTTPURLResponse(
                url: url, statusCode: answer.status, httpVersion: nil, headerFields: nil)
            else { return }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(answer.body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    var dir = ""

    override func setUpWithError() throws {
        Stub.answers = []
        Stub.seen = []
        dir = (NSTemporaryDirectory() as NSString).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let handoff = #"{"accessToken":"t0k","apiBaseURL":"https://api.example/api"}"#
        try Data(handoff.utf8).write(to: URL(fileURLWithPath: (dir as NSString).appendingPathComponent(LiveAPI.fileName)))
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(atPath: dir)
    }

    var stubbed: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [Stub.self]
        return configuration
    }

    func testItListsTheDevicesActiveCooksAndStopsEach() throws {
        Stub.answers = [
            (200, #"{"cooks":[{"id":"cook-1"}],"hasMore":false}"#),
            (200, #"{"id":"cook-1","status":"completed"}"#),
        ]
        let done = try LiveAPI(dir: dir).stopActiveCooks(on: "ios-device", configuration: stubbed)
        XCTAssertEqual(done, "stopped cook-1 on ios-device")
        XCTAssertEqual(Stub.seen, [
            "GET /api/cooks?deviceId=ios-device&status=active Bearer t0k",
            "POST /api/cooks/cook-1/stop Bearer t0k",
        ])
    }

    func testNoActiveCookStopsNothing() throws {
        Stub.answers = [(200, #"{"cooks":[],"hasMore":false}"#)]
        let done = try LiveAPI(dir: dir).stopActiveCooks(on: "ios-device", configuration: stubbed)
        XCTAssertEqual(done, "no cook was active on ios-device")
        XCTAssertEqual(Stub.seen.count, 1)
    }

    /// A stop that fails is tried again from the list: the next attempt lists
    /// the cooks again and stops what is still active.
    func testAFailedStopIsTriedAgainFromTheList() throws {
        Stub.answers = [
            (200, #"{"cooks":[{"id":"cook-1"}]}"#),
            (503, #"{"error":{"code":"UNAVAILABLE"}}"#),
            (200, #"{"cooks":[{"id":"cook-1"}]}"#),
            (200, #"{"id":"cook-1","status":"completed"}"#),
        ]
        let done = try LiveAPI(dir: dir).stopActiveCooks(on: "ios-device", configuration: stubbed)
        XCTAssertEqual(done, "stopped cook-1 on ios-device")
        XCTAssertEqual(Stub.seen.count, 4)
    }

    func testEveryAttemptFailingNamesEach() {
        Stub.answers = Array(repeating: (401, #"{"error":{"code":"UNAUTHORIZED"}}"#), count: LiveAPI.cleanupAttempts)
        XCTAssertThrowsError(try LiveAPI(dir: dir).stopActiveCooks(on: "ios-device", configuration: stubbed)) { error in
            XCTAssertEqual(
                "\(error)",
                "Attempt 1: GET cooks answered 401 UNAUTHORIZED. Attempt 2: GET cooks answered 401 UNAUTHORIZED."
                    + " Attempt 3: GET cooks answered 401 UNAUTHORIZED"
            )
        }
        XCTAssertEqual(Stub.seen.count, LiveAPI.cleanupAttempts)
    }
}
