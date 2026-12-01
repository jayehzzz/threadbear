import Foundation
import os

/// One photo's copy in file storage, started the moment the photo's picked
/// so that Send usually has nothing left to wait for.
///
/// That means uploading photos that might never be sent, and the backend only
/// deletes a photo once a command that carried it has finished. So this owns
/// its copy until `keep()`: dropped before then (the photo's taken out of the
/// composer, or the composer goes away), it stops the upload and takes the
/// copy back, wherever the dropping happened. A photo left behind by the app
/// being killed before that stays in storage.
public final class PhotoUpload: Sendable {
    private let task: Task<String, Error>
    private let discard: @Sendable (String) async -> Void
    private let state = OSAllocatedUnfairLock(initialState: State())

    private struct State: Sendable {
        var kept = false
        var completed = false
    }

    public init(upload: @escaping @Sendable () async throws -> String, discard: @escaping @Sendable (String) async -> Void) {
        let state = self.state
        task = Task(priority: .userInitiated) {
            let id = try await upload()
            state.withLock { $0.completed = true }
            return id
        }
        self.discard = discard
    }

    public var isCompleted: Bool {
        state.withLock { $0.completed }
    }

    public var storageId: String {
        get async throws { try await task.value }
    }

    /// It's gone with a message, so it's the backend's to delete from here.
    public func keep() {
        state.withLock { $0.kept = true }
    }

    deinit {
        guard !state.withLock({ $0.kept }) else { return }
        task.cancel()
        Task { [task, discard] in
            if let id = try? await task.value { await discard(id) }
        }
    }
}

/// One video's upload (1 file up to 10 MB, or up to 12 sequential 9 MB chunks).
/// Tracks every chunk `storageId` as soon as it lands so removing the video
/// partway through discards every already-uploaded chunk rather than leaking it
/// until Convex's 24-hour prune.
public final class VideoUpload: Sendable {
    private let task: Task<[String], Error>
    private let discard: @Sendable (String) async -> Void
    private let state = OSAllocatedUnfairLock(initialState: State())

    private struct State: Sendable {
        var kept = false
        var completed = false
        var uploaded: [String] = []
    }

    public init(
        chunkCount: Int,
        uploadChunk: @escaping @Sendable (Int) async throws -> String,
        discard: @escaping @Sendable (String) async -> Void,
        onProgress: (@Sendable (Int, Int) -> Void)? = nil
    ) {
        self.discard = discard
        let state = self.state
        task = Task(priority: .userInitiated) {
            var ids: [String] = []
            ids.reserveCapacity(chunkCount)
            onProgress?(0, chunkCount)
            do {
                for i in 0..<chunkCount {
                    try Task.checkCancellation()
                    let id = try await uploadChunk(i)
                    state.withLock { $0.uploaded.append(id) }
                    ids.append(id)
                    onProgress?(i + 1, chunkCount)
                }
                state.withLock { $0.completed = true }
                return ids
            } catch {
                // Clean up chunks that already uploaded on failure or cancellation.
                let partial = state.withLock { s -> [String] in
                    let copy = s.uploaded
                    s.uploaded = []
                    return copy
                }
                for id in partial { await discard(id) }
                throw error
            }
        }
    }

    public var isCompleted: Bool {
        state.withLock { $0.completed }
    }

    public var storageIds: [String] {
        get async throws { try await task.value }
    }

    /// Handed off to the backend on send/create, so the backend owns deletion now.
    public func keep() {
        state.withLock { $0.kept = true }
    }

    deinit {
        let shouldDiscard = state.withLock { !$0.kept }
        guard shouldDiscard else { return }
        task.cancel()
        let state = self.state
        Task { [task, discard] in
            let done = (try? await task.value) ?? []
            let leftover = state.withLock { s -> [String] in
                let copy = s.uploaded
                s.uploaded = []
                return copy
            }
            for id in Set(done + leftover) { await discard(id) }
        }
    }
}
