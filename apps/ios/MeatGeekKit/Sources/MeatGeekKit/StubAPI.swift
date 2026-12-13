import Foundation
public import MeatGeekAPI

/// An in-process `APIProtocol` (the generated client's protocol) with no
/// network behind it: each operation calls its `<operationId>Handler`, and a
/// handler nobody set throws `StubAPI.NotStubbed`.
///
/// The app uses `StubAPI.uiTest()` instead of the real client when launched
/// with `MEATGEEK_UI_TEST=1` (see `UITestMode`); unit tests set the handlers
/// they need. To give UI test mode a new screen's data, set that operation's
/// handler in `uiTest()`; when the spec gains an operation, add its handler
/// and method here (the compiler lists what is missing).
public struct StubAPI: APIProtocol {
    /// Thrown by an operation whose handler was not set.
    public struct NotStubbed: Error, Equatable, Sendable {
        public let operationID: String
    }

    public init() {}

    public var listCooksHandler: @Sendable (Operations.ListCooks.Input) async throws -> Operations.ListCooks.Output
        = { _ in throw NotStubbed(operationID: "listCooks") }
    public var startCookHandler: @Sendable (Operations.StartCook.Input) async throws -> Operations.StartCook.Output
        = { _ in throw NotStubbed(operationID: "startCook") }
    public var getCookHandler: @Sendable (Operations.GetCook.Input) async throws -> Operations.GetCook.Output
        = { _ in throw NotStubbed(operationID: "getCook") }
    public var getCookChartHandler: @Sendable (Operations.GetCookChart.Input) async throws -> Operations.GetCookChart.Output
        = { _ in throw NotStubbed(operationID: "getCookChart") }
    public var stopCookHandler: @Sendable (Operations.StopCook.Input) async throws -> Operations.StopCook.Output
        = { _ in throw NotStubbed(operationID: "stopCook") }
    public var updateCookTargetsHandler: @Sendable (Operations.UpdateCookTargets.Input) async throws -> Operations.UpdateCookTargets.Output
        = { _ in throw NotStubbed(operationID: "updateCookTargets") }
    public var acknowledgeMilestoneHandler: @Sendable (Operations.AcknowledgeMilestone.Input) async throws -> Operations.AcknowledgeMilestone.Output
        = { _ in throw NotStubbed(operationID: "acknowledgeMilestone") }
    public var acknowledgeAlarmHandler: @Sendable (Operations.AcknowledgeAlarm.Input) async throws -> Operations.AcknowledgeAlarm.Output
        = { _ in throw NotStubbed(operationID: "acknowledgeAlarm") }
    public var updateSmokerTargetHandler: @Sendable (Operations.UpdateSmokerTarget.Input) async throws -> Operations.UpdateSmokerTarget.Output
        = { _ in throw NotStubbed(operationID: "updateSmokerTarget") }
    public var updateSmokerRangeHandler: @Sendable (Operations.UpdateSmokerRange.Input) async throws -> Operations.UpdateSmokerRange.Output
        = { _ in throw NotStubbed(operationID: "updateSmokerRange") }
    public var negotiateHandler: @Sendable (Operations.Negotiate.Input) async throws -> Operations.Negotiate.Output
        = { _ in throw NotStubbed(operationID: "negotiate") }
    public var getCurrentTemperaturesHandler: @Sendable (Operations.GetCurrentTemperatures.Input) async throws -> Operations.GetCurrentTemperatures.Output
        = { _ in throw NotStubbed(operationID: "getCurrentTemperatures") }
    public var getTemperatureHistoryHandler: @Sendable (Operations.GetTemperatureHistory.Input) async throws -> Operations.GetTemperatureHistory.Output
        = { _ in throw NotStubbed(operationID: "getTemperatureHistory") }
    public var getDevicesHandler: @Sendable (Operations.GetDevices.Input) async throws -> Operations.GetDevices.Output
        = { _ in throw NotStubbed(operationID: "getDevices") }
    public var claimDeviceHandler: @Sendable (Operations.ClaimDevice.Input) async throws -> Operations.ClaimDevice.Output
        = { _ in throw NotStubbed(operationID: "claimDevice") }
    public var getDeviceHandler: @Sendable (Operations.GetDevice.Input) async throws -> Operations.GetDevice.Output
        = { _ in throw NotStubbed(operationID: "getDevice") }
    public var updateDeviceHandler: @Sendable (Operations.UpdateDevice.Input) async throws -> Operations.UpdateDevice.Output
        = { _ in throw NotStubbed(operationID: "updateDevice") }
    public var deleteDeviceHandler: @Sendable (Operations.DeleteDevice.Input) async throws -> Operations.DeleteDevice.Output
        = { _ in throw NotStubbed(operationID: "deleteDevice") }
    public var getUserProfileHandler: @Sendable (Operations.GetUserProfile.Input) async throws -> Operations.GetUserProfile.Output
        = { _ in throw NotStubbed(operationID: "getUserProfile") }
    public var putUserProfileHandler: @Sendable (Operations.PutUserProfile.Input) async throws -> Operations.PutUserProfile.Output
        = { _ in throw NotStubbed(operationID: "putUserProfile") }
    public var listRecipesHandler: @Sendable (Operations.ListRecipes.Input) async throws -> Operations.ListRecipes.Output
        = { _ in throw NotStubbed(operationID: "listRecipes") }
    public var createRecipeHandler: @Sendable (Operations.CreateRecipe.Input) async throws -> Operations.CreateRecipe.Output
        = { _ in throw NotStubbed(operationID: "createRecipe") }
    public var getRecipeHandler: @Sendable (Operations.GetRecipe.Input) async throws -> Operations.GetRecipe.Output
        = { _ in throw NotStubbed(operationID: "getRecipe") }
    public var updateRecipeHandler: @Sendable (Operations.UpdateRecipe.Input) async throws -> Operations.UpdateRecipe.Output
        = { _ in throw NotStubbed(operationID: "updateRecipe") }
    public var deleteRecipeHandler: @Sendable (Operations.DeleteRecipe.Input) async throws -> Operations.DeleteRecipe.Output
        = { _ in throw NotStubbed(operationID: "deleteRecipe") }
    public var getCosmosHealthHandler: @Sendable (Operations.GetCosmosHealth.Input) async throws -> Operations.GetCosmosHealth.Output
        = { _ in throw NotStubbed(operationID: "getCosmosHealth") }
    public var getApnsHealthHandler: @Sendable (Operations.GetApnsHealth.Input) async throws -> Operations.GetApnsHealth.Output
        = { _ in throw NotStubbed(operationID: "getApnsHealth") }
    public var listPushTokensHandler: @Sendable (Operations.ListPushTokens.Input) async throws -> Operations.ListPushTokens.Output
        = { _ in throw NotStubbed(operationID: "listPushTokens") }
    public var registerPushTokenHandler: @Sendable (Operations.RegisterPushToken.Input) async throws -> Operations.RegisterPushToken.Output
        = { _ in throw NotStubbed(operationID: "registerPushToken") }
    public var deletePushTokenHandler: @Sendable (Operations.DeletePushToken.Input) async throws -> Operations.DeletePushToken.Output
        = { _ in throw NotStubbed(operationID: "deletePushToken") }
    public var exportTracesHandler: @Sendable (Operations.ExportTraces.Input) async throws -> Operations.ExportTraces.Output
        = { _ in throw NotStubbed(operationID: "exportTraces") }
    public var exportMetricsHandler: @Sendable (Operations.ExportMetrics.Input) async throws -> Operations.ExportMetrics.Output
        = { _ in throw NotStubbed(operationID: "exportMetrics") }
}

extension StubAPI {
    public func listCooks(_ input: Operations.ListCooks.Input) async throws -> Operations.ListCooks.Output {
        try await listCooksHandler(input)
    }

    public func startCook(_ input: Operations.StartCook.Input) async throws -> Operations.StartCook.Output {
        try await startCookHandler(input)
    }

    public func getCook(_ input: Operations.GetCook.Input) async throws -> Operations.GetCook.Output {
        try await getCookHandler(input)
    }

    public func getCookChart(_ input: Operations.GetCookChart.Input) async throws -> Operations.GetCookChart.Output {
        try await getCookChartHandler(input)
    }

    public func stopCook(_ input: Operations.StopCook.Input) async throws -> Operations.StopCook.Output {
        try await stopCookHandler(input)
    }

    public func updateCookTargets(_ input: Operations.UpdateCookTargets.Input) async throws -> Operations.UpdateCookTargets.Output {
        try await updateCookTargetsHandler(input)
    }

    public func acknowledgeMilestone(_ input: Operations.AcknowledgeMilestone.Input) async throws -> Operations.AcknowledgeMilestone.Output {
        try await acknowledgeMilestoneHandler(input)
    }

    public func acknowledgeAlarm(_ input: Operations.AcknowledgeAlarm.Input) async throws -> Operations.AcknowledgeAlarm.Output {
        try await acknowledgeAlarmHandler(input)
    }

    public func updateSmokerTarget(_ input: Operations.UpdateSmokerTarget.Input) async throws -> Operations.UpdateSmokerTarget.Output {
        try await updateSmokerTargetHandler(input)
    }

    public func updateSmokerRange(_ input: Operations.UpdateSmokerRange.Input) async throws -> Operations.UpdateSmokerRange.Output {
        try await updateSmokerRangeHandler(input)
    }

    public func negotiate(_ input: Operations.Negotiate.Input) async throws -> Operations.Negotiate.Output {
        try await negotiateHandler(input)
    }

    public func getCurrentTemperatures(_ input: Operations.GetCurrentTemperatures.Input) async throws -> Operations.GetCurrentTemperatures.Output {
        try await getCurrentTemperaturesHandler(input)
    }

    public func getTemperatureHistory(_ input: Operations.GetTemperatureHistory.Input) async throws -> Operations.GetTemperatureHistory.Output {
        try await getTemperatureHistoryHandler(input)
    }

    public func getDevices(_ input: Operations.GetDevices.Input) async throws -> Operations.GetDevices.Output {
        try await getDevicesHandler(input)
    }

    public func claimDevice(_ input: Operations.ClaimDevice.Input) async throws -> Operations.ClaimDevice.Output {
        try await claimDeviceHandler(input)
    }

    public func getDevice(_ input: Operations.GetDevice.Input) async throws -> Operations.GetDevice.Output {
        try await getDeviceHandler(input)
    }

    public func updateDevice(_ input: Operations.UpdateDevice.Input) async throws -> Operations.UpdateDevice.Output {
        try await updateDeviceHandler(input)
    }

    public func deleteDevice(_ input: Operations.DeleteDevice.Input) async throws -> Operations.DeleteDevice.Output {
        try await deleteDeviceHandler(input)
    }

    public func getUserProfile(_ input: Operations.GetUserProfile.Input) async throws -> Operations.GetUserProfile.Output {
        try await getUserProfileHandler(input)
    }

    public func putUserProfile(_ input: Operations.PutUserProfile.Input) async throws -> Operations.PutUserProfile.Output {
        try await putUserProfileHandler(input)
    }

    public func listRecipes(_ input: Operations.ListRecipes.Input) async throws -> Operations.ListRecipes.Output {
        try await listRecipesHandler(input)
    }

    public func createRecipe(_ input: Operations.CreateRecipe.Input) async throws -> Operations.CreateRecipe.Output {
        try await createRecipeHandler(input)
    }

    public func getRecipe(_ input: Operations.GetRecipe.Input) async throws -> Operations.GetRecipe.Output {
        try await getRecipeHandler(input)
    }

    public func updateRecipe(_ input: Operations.UpdateRecipe.Input) async throws -> Operations.UpdateRecipe.Output {
        try await updateRecipeHandler(input)
    }

    public func deleteRecipe(_ input: Operations.DeleteRecipe.Input) async throws -> Operations.DeleteRecipe.Output {
        try await deleteRecipeHandler(input)
    }

    public func getCosmosHealth(_ input: Operations.GetCosmosHealth.Input) async throws -> Operations.GetCosmosHealth.Output {
        try await getCosmosHealthHandler(input)
    }

    public func getApnsHealth(_ input: Operations.GetApnsHealth.Input) async throws -> Operations.GetApnsHealth.Output {
        try await getApnsHealthHandler(input)
    }

    public func listPushTokens(_ input: Operations.ListPushTokens.Input) async throws -> Operations.ListPushTokens.Output {
        try await listPushTokensHandler(input)
    }

    public func registerPushToken(_ input: Operations.RegisterPushToken.Input) async throws -> Operations.RegisterPushToken.Output {
        try await registerPushTokenHandler(input)
    }

    public func deletePushToken(_ input: Operations.DeletePushToken.Input) async throws -> Operations.DeletePushToken.Output {
        try await deletePushTokenHandler(input)
    }

    public func exportTraces(_ input: Operations.ExportTraces.Input) async throws -> Operations.ExportTraces.Output {
        try await exportTracesHandler(input)
    }

    public func exportMetrics(_ input: Operations.ExportMetrics.Input) async throws -> Operations.ExportMetrics.Output {
        try await exportMetricsHandler(input)
    }
}

extension StubAPI {
    /// The user UI test mode's `GET /users/me` returns.
    public static let uiTestUserName = "Pat Owner"

    /// The stub the app runs on in UI test mode: `GET /users/me` answers
    /// `uiTestUserName`; the device routes are served by a `StubDevices` and
    /// the cook routes (list, start, get, stop, targets, chart) by a `StubCooks`, and the
    /// push-token routes by a `StubPushTokens`, all with
    /// timestamps from `now`. Every other operation is not stubbed (the app
    /// runs on `uiTestWithLive(clock:)`, which adds the live routes).
    public static func uiTest(now: @escaping @Sendable () -> Date = { UITestMode.fixedNow }) -> StubAPI {
        uiTestParts(now: now).api
    }

    /// `uiTest()` plus the SignalR side: `POST /negotiate` and
    /// `GET /temperatures/current/{deviceId}` are served by the returned
    /// `StubLive`, which pushes readings for the cooks this stub starts. Every
    /// timestamp comes from `clock`. With `profile` false the Owner has no
    /// profile until `PUT /users/me` creates one (`UITestMode.noProfileKey`).
    /// With `notifiedCook` the cooks include `UITestNotifications.notifiedCookID`,
    /// and `onAcknowledge` hears each Milestone acknowledge the stub answers,
    /// with its status code (#884).
    @MainActor
    public static func uiTestWithLive(
        clock: StubClock, profile: Bool = true, notifiedCook: Bool = false,
        onAcknowledge: (@Sendable (_ cookID: String, _ milestoneID: String, _ status: Int) async -> Void)? = nil
    ) -> (api: StubAPI, live: StubLive) {
        let parts = uiTestParts(now: { clock.now }, profile: profile, notifiedCook: notifiedCook)
        var api = parts.api
        let cooks = parts.cooks
        let live = StubLive(cooks: cooks, clock: clock)
        api.negotiateHandler = { _ in await live.negotiate() }
        api.getCurrentTemperaturesHandler = { input in await live.current(input) }
        // acknowledge-milestone.ts: an acknowledge that changed the Milestone
        // also sends `cook_changed`; one that changed nothing sends nothing.
        api.acknowledgeMilestoneHandler = { input in
            mg884Kit.log("stub acknowledge handler start")
            let before = await cooks.get(.init(path: .init(cookId: input.path.cookId)))
            let output = await cooks.acknowledge(input)
            mg884Kit.log("stub acknowledge handler answered")
            if case .ok(let ok) = output, let after = try? ok.body.json,
               case .ok(let old) = before, (try? old.body.json) != after {
                await live.sendCookChanged(after)
            }
            await onAcknowledge?(
                input.path.cookId, input.path.milestoneId, UITestNotifications.status(output)
            )
            return output
        }
        return (api, live)
    }

    private static func uiTestParts(
        now: @escaping @Sendable () -> Date, profile hasProfile: Bool = true, notifiedCook: Bool = false
    ) -> (api: StubAPI, cooks: StubCooks) {
        var api = StubAPI()
        let devices = StubDevices(now: now)
        api.getDevicesHandler = { _ in await devices.list() }
        api.claimDeviceHandler = { input in await devices.claim(input) }
        api.updateDeviceHandler = { input in await devices.update(input) }
        api.deleteDeviceHandler = { input in await devices.release(input) }
        let cooks = StubCooks(now: now, devices: devices, notifiedCook: notifiedCook)
        api.listCooksHandler = { input in await cooks.list(input) }
        api.startCookHandler = { input in await cooks.start(input) }
        api.getCookHandler = { input in await cooks.get(input) }
        api.stopCookHandler = { input in await cooks.stop(input) }
        api.updateCookTargetsHandler = { input in await cooks.updateTargets(input) }
        api.acknowledgeMilestoneHandler = { input in await cooks.acknowledge(input) }
        api.updateSmokerTargetHandler = { input in await cooks.updateSmokerTarget(input) }
        api.updateSmokerRangeHandler = { input in await cooks.updateSmokerRange(input) }
        api.getCookChartHandler = { input in await cooks.chart(input) }
        // The fixed user decodes from a literal, so it never fails.
        // swiftlint:disable:next force_try
        let profile = StubProfile(user: hasProfile ? try! user(name: uiTestUserName) : nil) { range in
            await cooks.setOwnerDefaultSmokerRange(range)
        }
        api.getUserProfileHandler = { _ in await profile.get() }
        api.putUserProfileHandler = { input in await profile.put(input) }
        let pushTokens = StubPushTokens(now: now)
        api.listPushTokensHandler = { _ in await pushTokens.list() }
        api.registerPushTokenHandler = { input in await pushTokens.register(input) }
        api.deletePushTokenHandler = { input in await pushTokens.delete(input) }
        return (api, cooks)
    }

    /// A `User` as `GET /users/me` returns it, with the API's default
    /// preferences (DEFAULT_USER_PREFERENCES in
    /// apps/api/src/shared/cosmos/users-repository.ts).
    public static func user(name: String) throws -> Components.Schemas.User {
        let body = """
        {
          "id": "tid:oid",
          "email": "pat@example.test",
          "name": \(String(decoding: try JSONEncoder().encode(name), as: UTF8.self)),
          "preferences": {
            "temperatureUnit": "fahrenheit",
            "timeZone": "UTC",
            "notifications": {
              "tempAlerts": true,
              "pushNotifications": {
                "enabled": true,
                "sound": true,
                "vibration": true,
                "quietHours": { "enabled": false, "startTime": "22:00", "endTime": "07:00" }
              },
              "email": { "enabled": false, "frequency": "daily" },
              "sms": { "enabled": false }
            },
            "defaultTargetTemps": {},
            "privacy": { "shareData": false, "publicProfile": false, "allowAnalytics": false },
            "display": { "theme": "auto", "compactMode": false, "showAdvancedMetrics": false }
          },
          "devices": ["meatgeek3"],
          "createdAt": "2026-11-20T15:00:00.000Z"
        }
        """
        return try APIClientFactory.makeJSONDecoder().decode(Components.Schemas.User.self, from: Data(body.utf8))
    }
}
