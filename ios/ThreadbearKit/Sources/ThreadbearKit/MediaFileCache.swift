import Foundation

/// Moving media kept between looks. Call from the picture loader's actor.
/// Disk bytes and file count are charged before a write, including after restart.
public struct MediaFileCache: Sendable {
    public let folder: URL
    public let byteLimit: Int
    public let fileLimit: Int
    public let maxAge: TimeInterval

    public init(folder: URL, byteLimit: Int = 128 * 1024 * 1024, fileLimit: Int = 64, maxAge: TimeInterval = 7 * 24 * 60 * 60) {
        self.folder = folder
        self.byteLimit = byteLimit
        self.fileLimit = fileLimit
        self.maxAge = maxAge
        try? sweep()
    }

    private struct Entry {
        let url: URL
        let size: Int
        let used: Date
    }

    private func entries(now: Date) throws -> [Entry] {
        let fm = FileManager.default
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        var out: [Entry] = []
        for file in try fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
            let attrs = try fm.attributesOfItem(atPath: file.path)
            let used = attrs[.modificationDate] as? Date ?? .distantPast
            let name = file.deletingPathExtension().lastPathComponent
            let validName = name.count == 64 && name.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
            guard attrs[.type] as? FileAttributeType == .typeRegular, validName, now.timeIntervalSince(used) <= maxAge else {
                try fm.removeItem(at: file)
                continue
            }
            out.append(Entry(url: file, size: (attrs[.size] as? NSNumber)?.intValue ?? 0, used: used))
        }
        return out.sorted { $0.used == $1.used ? $0.url.path < $1.url.path : $0.used < $1.used }
    }

    public func sweep(now: Date = Date()) throws {
        try makeRoom(addingBytes: 0, addingFiles: 0, now: now)
    }

    private func makeRoom(addingBytes: Int, addingFiles: Int, now: Date) throws {
        var all = try entries(now: now)
        var bytes = all.reduce(0) { $0 + $1.size }
        while bytes + addingBytes > byteLimit || all.count + addingFiles > fileLimit {
            guard !all.isEmpty else { throw CocoaError(.fileWriteOutOfSpace) }
            let old = all.removeFirst()
            try FileManager.default.removeItem(at: old.url)
            bytes -= old.size
        }
    }

    /// Touch a decoded picture's file too; an evicted file must be downloaded again.
    public func touch(_ file: URL, now: Date = Date()) -> Bool {
        guard file.deletingLastPathComponent().standardizedFileURL.path == folder.standardizedFileURL.path,
              let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
              attrs[.type] as? FileAttributeType == .typeRegular else { return false }
        do {
            try FileManager.default.setAttributes([.modificationDate: now], ofItemAtPath: file.path)
            return true
        } catch { return false }
    }

    public func save(_ data: Data, key: String, ext: String, now: Date = Date()) throws -> URL {
        guard data.count <= byteLimit, fileLimit > 0,
              key.count == 64, key.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              !ext.isEmpty, ext.count <= 10, ext.utf8.allSatisfy({ (48...57).contains($0) || (97...122).contains($0) }) else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        try sweep(now: now)
        let file = folder.appendingPathComponent(key).appendingPathExtension(ext)
        if touch(file, now: now) { return file }
        try makeRoom(addingBytes: data.count, addingFiles: 1, now: now)
        try data.write(to: file, options: .atomic)
        try FileManager.default.setAttributes([.modificationDate: now], ofItemAtPath: file.path)
        return file
    }
}

