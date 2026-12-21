import Foundation
import Testing
@testable import ThreadbearKit

@Suite struct NewThreadChoicesTests {
    @Test func startSurvivesRelaunchBeforeAndAfterAcknowledgement() throws {
        var start = TextStart(message: "Idea", runnerId: "m5", settings: .init(model: "chosen"))
        #expect(start.delivery == .local)
        let first = start.beginSubmission()
        let key = try #require(first)
        let saved = try JSONEncoder().encode(start)
        var retry = try JSONDecoder().decode(TextStart.self, from: saved)
        let repeated = retry.beginSubmission()
        #expect(repeated == key)
        #expect(retry.runnerId == "m5")
        #expect(retry.settings.model == "chosen")
        retry.accept("cmd")
        var accepted = try JSONDecoder().decode(TextStart.self, from: JSONEncoder().encode(retry))
        let afterReceipt = accepted.beginSubmission()
        #expect(afterReceipt == nil)
        #expect(accepted.delivery == .accepted("cmd"))
        accepted.fail("No such folder")
        let afterFailure = accepted.beginSubmission()
        #expect(afterFailure == nil)
    }

    @Test func accountsDecodeWithAndWithoutModels() throws {
        let json = #"""
        [{"id":"claude-3","provider":"claude","title":"three@example.com","usage":{"windows":[],"readAt":"x","source":"live"},
          "models":[{"id":"opus","title":"Opus 5.5","effortLevels":["low","high","max"]}],"defaultEffort":"high"},
         {"id":"codex-main","provider":"codex","title":"Codex · me"}]
        """#
        let accounts = try JSONDecoder().decode([PhoneAccount].self, from: Data(json.utf8))
        #expect(accounts.map(\.id) == ["claude-3", "codex-main"])
        #expect(accounts[0].models == [PhoneModelChoice(id: "opus", title: "Opus 5.5", effortLevels: ["low", "high", "max"])])
        #expect(accounts[1].models.isEmpty)
    }

    @Test func modelsComeClaudeFirstAndOnceEach() {
        let accounts = [
            PhoneAccount(id: "codex-main", provider: "codex", title: "C", models: [PhoneModelChoice(id: "astra", title: "Astra")]),
            PhoneAccount(id: "claude-1", provider: "claude", title: "1", models: [PhoneModelChoice(id: "opus", title: "Opus"), PhoneModelChoice(id: "haiku", title: "Haiku")]),
            PhoneAccount(id: "claude-2", provider: "claude", title: "2", models: [PhoneModelChoice(id: "opus", title: "Opus")]),
        ]
        #expect(NewThreadChoices.models(accounts).map(\.id) == ["opus", "haiku", "astra"])
    }

    @Test func effortsFollowTheModel() {
        let codex = PhoneModelChoice(id: "astra", title: "Astra", effortLevels: ["low", "medium", "ultra", "weird"])
        #expect(NewThreadChoices.efforts(for: codex) == ["low", "medium", "ultra"])
        #expect(NewThreadChoices.efforts(for: nil) == ["low", "medium", "high", "xhigh", "max"])
        #expect(NewThreadChoices.keeps(effort: "ultra", model: codex))
        #expect(!NewThreadChoices.keeps(effort: "ultra", model: nil))
        #expect(NewThreadChoices.keeps(effort: nil, model: nil))
        #expect(NewThreadChoices.effortTitle("xhigh") == "Extra high")
    }

    /// The Mac asleep on 6 Nov left the phone with nowhere to start a thread:
    /// the picker starts on the first runner online in Mike's order.
    @Test func runnerIsTheFirstOnlineInOrder() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let asleep = PhoneRunner(runnerId: "laptop", name: "Laptop", lastSeenAt: now.addingTimeInterval(-600), placed: true, main: true)
        let draining = PhoneRunner(runnerId: "build-box", name: "Build box", lastSeenAt: now, draining: true, placed: true)
        let mini = PhoneRunner(runnerId: "mac-mini", name: "Mac mini", lastSeenAt: now, placed: true)
        #expect(NewThreadChoices.runner([asleep, draining, mini], now: now)?.runnerId == "mac-mini")
        #expect(NewThreadChoices.runner([mini, asleep], now: now)?.runnerId == "mac-mini")
        // None online: the first, to wait for.
        #expect(NewThreadChoices.runner([asleep, draining], now: now)?.runnerId == "laptop")
        #expect(NewThreadChoices.runner([], now: now) == nil)
    }

    /// A Mac with a runner key only gets Mike's words when he's put it in his
    /// order (Codex's review): with no order, the main Mac, asleep or not.
    @Test func anUnplacedRunnerIsNeverPickedForHim() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let asleep = PhoneRunner(runnerId: "laptop", name: "Laptop", lastSeenAt: now.addingTimeInterval(-600), main: true)
        let mini = PhoneRunner(runnerId: "mac-mini", name: "Mac mini", lastSeenAt: now)
        #expect(NewThreadChoices.runner([mini, asleep], now: now)?.runnerId == "laptop")
        // No main Mac known: nothing picked, so the backend decides.
        #expect(NewThreadChoices.runner([mini, PhoneRunner(runnerId: "laptop", name: "Laptop", lastSeenAt: now)], now: now) == nil)
    }

    @Test func modelsFollowTheRunner() {
        let accounts = [
            PhoneAccount(id: "claude-laptop", runnerId: "laptop", provider: "claude", title: "1", models: [PhoneModelChoice(id: "opus", title: "Opus")]),
            PhoneAccount(id: "codex-mini", runnerId: "mac-mini", provider: "codex", title: "C", models: [PhoneModelChoice(id: "astra", title: "Astra")]),
        ]
        #expect(NewThreadChoices.models(accounts, runnerId: "mac-mini").map(\.id) == ["astra"])
        #expect(NewThreadChoices.models(accounts, runnerId: nil).map(\.id) == ["opus", "astra"])
        // A runner with no logins mirrored yet offers none, rather than another Mac's.
        #expect(NewThreadChoices.models(accounts, runnerId: "cloud").isEmpty)
    }

    @Test func fakeKeepsTheOrderItsGiven() async throws {
        let backend = FakeBackend(turnDelay: .zero, runners: true)
        try await backend.setRunnerOrder(["cloud", "mac"])
        var stream = backend.runners().makeAsyncIterator()
        let runners = try await stream.next()
        #expect(runners?.map(\.runnerId) == ["cloud", "mac", "mini"])
    }

    @Test func fakeStarredModelsSyncAndRespectOnlyIfUnset() async throws {
        let backend = FakeBackend(turnDelay: .zero)
        let saved = try await backend.setStarredModels(["opencode:google/gemini-4-neon", "codex:gpt-6.2-sol", "codex:gpt-6.2-sol"])
        #expect(saved == StarredModelsSnapshot(models: ["opencode:google/gemini-4-neon", "codex:gpt-6.2-sol"], rev: 2))
        var stream = backend.starredModels().makeAsyncIterator()
        let listed = try await stream.next()
        #expect(listed == StarredModelsSnapshot(models: ["opencode:google/gemini-4-neon", "codex:gpt-6.2-sol"], rev: 2))
        // FakeBackend starts with an initialized (empty) list, so onlyIfUnset keeps the saved list.
        let kept = try await backend.setStarredModels(["claude:opus"], onlyIfUnset: true)
        #expect(kept == StarredModelsSnapshot(models: ["opencode:google/gemini-4-neon", "codex:gpt-6.2-sol"], rev: 2))
    }

    @Test func convexStarredModelsDecodesNullAndListAndSendsWireArgs() async throws {
        final class StarredTransport: ConvexTransport, @unchecked Sendable {
            let lock = NSLock()
            var mutations: [(String, [String: JSONValue])] = []
            let payloads: [Data]
            init(payloads: [Data]) { self.payloads = payloads }
            func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> {
                let payloads = self.payloads
                return AsyncThrowingStream { c in
                    for p in payloads { c.yield(p) }
                    c.finish()
                }
            }
            func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data { Data("null".utf8) }
            func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
                lock.withLock { mutations.append((name, args)) }
                return Data(#"{"models":["opencode:google/gemini-4-neon"],"rev":1}"#.utf8)
            }
            func action(_ name: String, _ args: [String: JSONValue]) async throws -> Data { Data("null".utf8) }
            func connectionStates() -> AsyncStream<Bool> { AsyncStream { $0.finish() } }
        }

        let transport = StarredTransport(payloads: [
            Data("null".utf8),
            Data(#"{"models":["opencode:google/gemini-4-neon","codex:gpt-6.2-sol"],"rev":1}"#.utf8),
            Data(#"{"models":[],"rev":2}"#.utf8),
        ])
        let backend = ConvexBackend(transport: transport, token: "tb_x")
        var seen: [StarredModelsSnapshot?] = []
        for try await value in backend.starredModels() {
            seen.append(value)
        }
        #expect(seen == [
            nil,
            StarredModelsSnapshot(models: ["opencode:google/gemini-4-neon", "codex:gpt-6.2-sol"], rev: 1),
            StarredModelsSnapshot(models: [], rev: 2),
        ])

        let saved = try await backend.setStarredModels(["opencode:google/gemini-4-neon"], onlyIfUnset: true)
        #expect(saved == StarredModelsSnapshot(models: ["opencode:google/gemini-4-neon"], rev: 1))
        let call = transport.lock.withLock { transport.mutations.first }
        #expect(call?.0 == "phone:setStarredModels")
        #expect(call?.1["models"] == .array([.string("opencode:google/gemini-4-neon")]))
        #expect(call?.1["onlyIfUnset"] == .bool(true))
    }

    @Test func convexUserPrefsDecodesAndSendsPartialPatches() async throws {
        final class PrefsTransport: ConvexTransport, @unchecked Sendable {
            let lock = NSLock()
            var mutations: [(String, [String: JSONValue])] = []
            let payloads: [Data]
            init(payloads: [Data]) { self.payloads = payloads }
            func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> {
                let payloads = self.payloads
                return AsyncThrowingStream { c in
                    for p in payloads { c.yield(p) }
                    c.finish()
                }
            }
            func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data { Data("null".utf8) }
            func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
                lock.withLock { mutations.append((name, args)) }
                return Data(#"{"accent":"honey","revs":{"accent":2}}"#.utf8)
            }
            func action(_ name: String, _ args: [String: JSONValue]) async throws -> Data { Data("null".utf8) }
            func connectionStates() -> AsyncStream<Bool> { AsyncStream { $0.finish() } }
        }

        let transport = PrefsTransport(payloads: [
            Data("null".utf8),
            Data(#"{"recentSlash":["commit"],"lastPicker":{"poolId":"convex","poolProviders":{"convex":"opencode"},"models":{"opencode":"google/gemini-4-neon"}},"accent":"fur","dictationWords":["Threadbear"],"revs":{"recentSlash":1,"lastPicker":1,"accent":1,"dictationWords":1}}"#.utf8),
        ])
        let backend = ConvexBackend(transport: transport, token: "tb_x")
        var seen: [UserPrefsSnapshot?] = []
        for try await value in backend.userPrefs() {
            seen.append(value)
        }
        #expect(seen.count == 2)
        #expect(seen[0] == nil)
        #expect(seen[1]?.accent == "fur")
        #expect(seen[1]?.lastPicker?.poolId == "convex")
        #expect(seen[1]?.recentSlash == ["commit"])
        #expect(seen[1]?.dictationWords == ["Threadbear"])

        let saved = try await backend.setUserPrefs(UserPrefsPatch(accent: "honey"), onlyIfUnset: true)
        #expect(saved.accent == "honey")
        #expect(saved.rev(for: "accent") == 2)
        let call = transport.lock.withLock { transport.mutations.first }
        #expect(call?.0 == "phone:setUserPrefs")
        #expect(call?.1["onlyIfUnset"] == .bool(true))
    }

    @Test func newThreadPickerHonorsSyncedLastPickerChoices() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let pools = [
            PhoneUsagePool(id: "main", title: "Main", accountIds: ["claude-1"]),
            PhoneUsagePool(id: "convex", title: "Convex", accountIds: ["opencode-main"]),
        ]
        let accounts = [
            PhoneAccount(id: "claude-1", runnerId: "mac", provider: "claude", title: "1", defaultModel: "opus",
                         models: [PhoneModelChoice(id: "opus", title: "Opus")]),
            PhoneAccount(id: "opencode-main", runnerId: "mac", provider: "opencode", title: "OpenCode",
                         models: [PhoneModelChoice(id: "google/gemini-4-neon", title: "Gemini 4 Neon")]),
        ]
        let runner = PhoneRunner(
            runnerId: "mac", name: "Mac", lastSeenAt: now,
            usagePools: pools,
            defaults: PhoneRunnerDefaults(poolId: "main", accountId: "claude-1", models: ["claude": "opus"])
        )
        let remembered = LastPickerPrefs(
            poolId: "convex",
            poolProviders: ["convex": "opencode"],
            models: ["opencode": "google/gemini-4-neon"]
        )
        let ctx = ModelPickerContext.forNewThread(
            settings: NewThreadSettings(),
            runner: runner,
            accounts: accounts,
            remembered: remembered,
            now: now
        )
        #expect(ctx.poolId == "convex")
        #expect(ctx.provider == "opencode")
        #expect(ctx.effectiveModel == "google/gemini-4-neon")
        let wire = ctx.resolvedNewThreadSettings(draft: NewThreadSettings())
        #expect(wire.poolId == "convex")
        #expect(wire.provider == "opencode")
        #expect(wire.model == "google/gemini-4-neon")
    }

    @Test func newThreadPickerSkipsFolderKeptPoolsOnFallbackButAllowsExplicitPick() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let pools = [
            PhoneUsagePool(id: "convex", title: "Convex", accountIds: ["opencode-main"], folderKept: true),
            PhoneUsagePool(id: "main", title: "Main", accountIds: ["claude-1"]),
        ]
        let accounts = [
            PhoneAccount(id: "claude-1", runnerId: "mac", provider: "claude", title: "1", defaultModel: "opus",
                         models: [PhoneModelChoice(id: "opus", title: "Opus")]),
            PhoneAccount(id: "opencode-main", runnerId: "mac", provider: "opencode", title: "OpenCode",
                         models: [PhoneModelChoice(id: "google/gemini-4-neon", title: "Gemini 4 Neon")]),
        ]
        let runner = PhoneRunner(
            runnerId: "mac", name: "Mac", lastSeenAt: now,
            usagePools: pools,
            defaults: PhoneRunnerDefaults(poolId: "convex", accountId: "claude-1", models: ["claude": "opus"])
        )
        let remembered = LastPickerPrefs(
            poolId: "convex",
            poolProviders: ["convex": "opencode"],
            models: ["opencode": "google/gemini-4-neon"]
        )
        let fallback = ModelPickerContext.forNewThread(
            settings: NewThreadSettings(),
            runner: runner,
            accounts: accounts,
            remembered: remembered,
            now: now
        )
        #expect(fallback.poolId == "main")
        #expect(fallback.provider == "claude")

        let explicit = ModelPickerContext.forNewThread(
            settings: NewThreadSettings(poolId: "convex"),
            runner: runner,
            accounts: accounts,
            remembered: remembered,
            now: now
        )
        #expect(explicit.poolId == "convex")
        #expect(explicit.provider == "opencode")

        // When every pool is folder-kept, skip remembered and prefer runner default (matching Mac).
        let allKeptRunner = PhoneRunner(
            runnerId: "mac", name: "Mac", lastSeenAt: now,
            usagePools: [
                PhoneUsagePool(id: "convex", title: "Convex", accountIds: ["opencode-main"], folderKept: true),
                PhoneUsagePool(id: "work", title: "Work", accountIds: ["claude-1"], folderKept: true),
            ],
            defaults: PhoneRunnerDefaults(poolId: "work", accountId: "claude-1", models: ["claude": "opus"])
        )
        let allKept = ModelPickerContext.forNewThread(
            settings: NewThreadSettings(),
            runner: allKeptRunner,
            accounts: accounts,
            remembered: remembered,
            now: now
        )
        #expect(allKept.poolId == "work")
    }
}
