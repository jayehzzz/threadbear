import PhotosUI
import SwiftUI
import ThreadbearKit
import UniformTypeIdentifiers

/// A photo or video waiting in a composer, already prepared off the main thread
/// (`PhotoPrep.prepared` or `VideoExporter.prepare`). Its upload starts right
/// away and goes back if dropped before it's sent; retrying a failed send
/// reuses completed uploads rather than leaving duplicates in Convex.
@MainActor @Observable final class PickedPhoto: Identifiable {
    enum Payload: Sendable {
        case photo(Data)
        case video(fileURL: URL, name: String?, duration: Double, byteCount: Int)
    }

    nonisolated let id = UUID()
    nonisolated let payload: Payload
    let thumbnail: UIImage
    @ObservationIgnored var upload: PhotoUpload?
    @ObservationIgnored var videoUpload: VideoUpload?
    /// Which connection the upload started on (`AppModel.startUpload`).
    @ObservationIgnored var uploadConnection = 0
    @ObservationIgnored var uploadPairingEpoch = -1
    /// Live chunk progress for a video while uploading: `(done, total)`, nil once done.
    var uploadProgress: (done: Int, total: Int)?

    init(_ prepared: PhotoPrep.Prepared) {
        payload = .photo(prepared.jpeg)
        thumbnail = UIImage(cgImage: prepared.thumbnail)
    }

    init(_ prepared: PreparedVideo) {
        payload = .video(fileURL: prepared.fileURL, name: prepared.name, duration: prepared.duration, byteCount: prepared.byteCount)
        thumbnail = UIImage(cgImage: prepared.thumbnail)
    }

    var isVideo: Bool {
        if case .video = payload { true } else { false }
    }

    var mediaKind: InlinePictures.MediaKind { isVideo ? .video : .photo }

    var duration: Double? {
        if case let .video(_, _, duration, _) = payload { duration } else { nil }
    }

    deinit {
        if case let .video(fileURL, _, _, _) = payload {
            try? FileManager.default.removeItem(at: fileURL)
        }
    }
}

/// Where a composer's cursor is, in its words (UTF-16). A plain reference,
/// so moving the cursor doesn't redraw the composer; the text field keeps
/// it up to date and puts the cursor back there after the words change.
final class TextCursor {
    var range = NSRange(location: NSNotFound, length: 0)
}

/// A composer's words and attachments together: each photo or video a chip in
/// the words, a mark there (`InlinePictures`), and the attachments in order.
@MainActor struct PhotoWords {
    var text: Binding<String>
    var photos: Binding<[PickedPhoto]>
    /// Attachments being read and prepared, which the strip shows as spinners.
    /// Reading or compressing one can take seconds when iCloud has the original.
    var adding: Binding<Int>
    var cursor: TextCursor

    /// How many more it can take, counting the ones on their way.
    var room: Int { max(0, PhotoPrep.maxPhotos - photos.wrappedValue.count - adding.wrappedValue) }

    /// Reads and prepares each photo off the main thread, shows it as soon
    /// as it's ready and starts uploading it. All at once, so one waiting on
    /// iCloud doesn't hold up the rest, but they go in in the order given.
    /// `inTurn` reads each in the same turn it's prepared in, two at a time,
    /// for pasted ones, whose sizes nobody chose: then no more than two
    /// pictures' bytes are held at once.
    func add(_ loads: [@Sendable () async -> Data?], model: AppModel, inTurn: Bool = false) {
        let loads = Array(loads.prefix(room))
        guard !loads.isEmpty else { return }
        let pairingEpoch = model.currentPairingEpoch
        adding.wrappedValue += loads.count
        let reading = loads.map { load in
            Task.detached(priority: .userInitiated) { () -> PhotoPrep.Prepared? in
                if inTurn {
                    return await PhotoPrep.inTurn {
                        guard let data = await load() else { return nil }
                        return PhotoPrep.prepared(from: data)
                    }
                }
                guard let data = await load() else { return nil }
                return await PhotoPrep.preparedInTurn(from: data)
            }
        }
        Task {
            for task in reading {
                let prepared = await task.value
                adding.wrappedValue -= 1
                guard model.liveBackend(forPairing: pairingEpoch) != nil else { continue }
                if let prepared {
                    let photo = PickedPhoto(prepared)
                    model.startUpload(photo, forPairing: pairingEpoch)
                    insert([photo])
                } else {
                    model.report(TransportError.server("Couldn't read that photo."))
                }
            }
        }
    }

    /// Reads and prepares mixed photos and videos chosen from the library,
    /// keeping the picker's order. Live Photos advertise both `.image` and
    /// `.movie`, so only items that don't conform to `.image` go through the
    /// video exporter.
    func addPickerItems(_ items: [PhotosPickerItem], model: AppModel) {
        let items = Array(items.prefix(room))
        guard !items.isEmpty else { return }
        let pairingEpoch = model.currentPairingEpoch
        adding.wrappedValue += items.count
        enum Ready: Sendable {
            case photo(PhotoPrep.Prepared)
            case video(PreparedVideo)
            case failed(String)
        }
        let allowVideos = model.canSendVideos
        let reading = items.map { item in
            let isVideo = allowVideos
                && item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) })
                && !item.supportedContentTypes.contains(where: { $0.conforms(to: .image) })
            return Task.detached(priority: .userInitiated) { () -> Ready in
                if isVideo {
                    do {
                        guard let picked = try await item.loadTransferable(type: PickedVideoFile.self) else {
                            return .failed("Couldn't read that video.")
                        }
                        return .video(try await VideoExporter.prepare(sourceURL: picked.url, name: picked.name))
                    } catch {
                        return .failed(error.localizedDescription)
                    }
                }
                guard let data = try? await item.loadTransferable(type: Data.self),
                      let prepared = await PhotoPrep.preparedInTurn(from: data) else {
                    return .failed("Couldn't read that photo.")
                }
                return .photo(prepared)
            }
        }
        Task {
            for task in reading {
                let result = await task.value
                adding.wrappedValue -= 1
                guard model.liveBackend(forPairing: pairingEpoch) != nil else {
                    if case .video(let prepared) = result {
                        try? FileManager.default.removeItem(at: prepared.fileURL)
                    }
                    continue
                }
                switch result {
                case .photo(let prepared):
                    let item = PickedPhoto(prepared)
                    model.startUpload(item, forPairing: pairingEpoch)
                    insert([item])
                case .video(let prepared):
                    let item = PickedPhoto(prepared)
                    model.startUpload(item, forPairing: pairingEpoch)
                    insert([item])
                case .failed(let message):
                    model.report(TransportError.server(message))
                }
            }
        }
    }

    /// Compresses and adds a camera-recorded video already copied to a temp URL.
    func addVideoFile(_ url: URL, name: String?, model: AppModel) {
        guard room > 0 else {
            try? FileManager.default.removeItem(at: url)
            return
        }
        let pairingEpoch = model.currentPairingEpoch
        adding.wrappedValue += 1
        let preparing = Task.detached(priority: .userInitiated) { () -> Result<PreparedVideo, Error> in
            do {
                return .success(try await VideoExporter.prepare(sourceURL: url, name: name))
            } catch {
                return .failure(error)
            }
        }
        Task {
            let result = await preparing.value
            adding.wrappedValue -= 1
            guard model.liveBackend(forPairing: pairingEpoch) != nil else {
                if case .success(let prepared) = result {
                    try? FileManager.default.removeItem(at: prepared.fileURL)
                }
                return
            }
            switch result {
            case .success(let prepared):
                let item = PickedPhoto(prepared)
                model.startUpload(item, forPairing: pairingEpoch)
                insert([item])
            case .failure(let error):
                model.report(error)
            }
        }
    }

    /// Photos pasted in, as many as still fit, each read off the main
    /// thread as the file it was copied as and prepared as a picked one is.
    /// Never a UIImage made into a full-size JPEG first: a small file that
    /// unpacks to a huge picture did all that work before any limit could
    /// look at it (Daybreak, 7 Nov 2026).
    func addPasted(_ items: [NSItemProvider], model: AppModel) {
        add(items.map { PastedItem(provider: $0) }.map { item in { await Self.pastedData(item) } }, model: model, inTurn: true)
    }

    /// NSItemProvider isn't marked Sendable, but it's made to be read from
    /// any thread (its loads call back on one of their own).
    nonisolated private struct PastedItem: @unchecked Sendable { let provider: NSItemProvider }

    /// The picture's own bytes, or nil past PhotoPrep's limits (by its
    /// file's size, before reading it; its width and height are checked
    /// when it's prepared). Only ever as a file: its data in memory could
    /// be any size before anything could look (cross-lab review, 7 Nov).
    nonisolated private static func pastedData(_ pasted: PastedItem) async -> Data? {
        let item = pasted.provider
        let type = UTType.image.identifier
        return await withCheckedContinuation { done in
            _ = item.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                guard let url, let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
                      size <= PhotoPrep.maxSourceBytes else { return done.resume(returning: nil) }
                done.resume(returning: try? Data(contentsOf: url))
            }
        }
    }

    /// New attachments as chips where the cursor is (the end, before it's been
    /// in the box), as many as still fit.
    func insert(_ new: [PickedPhoto]) {
        let have = photos.wrappedValue
        let new = Array(new.prefix(max(0, PhotoPrep.maxPhotos - have.count)))
        guard !new.isEmpty else { return }
        let words = InlinePictures.normalized(text.wrappedValue, count: have.count)
        let at = cursor.range.location == NSNotFound ? NSRange(location: (words as NSString).length, length: 0) : cursor.range
        let result = InlinePictures.inserting(new.count, in: words, replacing: at)
        var all = have
        all.insert(contentsOf: new, at: min(result.firstIndex, all.count))
        cursor.range = NSRange(location: result.cursor, length: 0)
        photos.wrappedValue = all
        text.wrappedValue = result.text
    }

    /// The strip's remove button: the attachment and its chip.
    func remove(_ photo: PickedPhoto) {
        var all = photos.wrappedValue
        guard let index = all.firstIndex(where: { $0.id == photo.id }) else { return }
        let words = InlinePictures.normalized(text.wrappedValue, count: all.count)
        all.remove(at: index)
        photos.wrappedValue = all
        text.wrappedValue = InlinePictures.removingMark(index, from: words)
    }

    /// What's sent: the words with each chip as a `[Picture N]` or `[Video N]`
    /// marker, or none when there are only attachments.
    var message: String {
        let items = photos.wrappedValue
        return InlinePictures.sentText(
            InlinePictures.normalized(text.wrappedValue, count: items.count),
            kinds: items.map(\.mediaKind)
        ).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// The menu that adds a photo or video: take/record one or choose from the
/// library. The library picker runs outside the app, so it needs no permission;
/// the camera asks the first time. Left out where there's no camera (the simulator).
struct PhotoMenu<Label: View>: View {
    @Environment(AppModel.self) private var model
    var words: PhotoWords
    @ViewBuilder var label: () -> Label
    @State private var choosing = false
    @State private var chosen: [PhotosPickerItem] = []
    @State private var cameraMode: CameraPicker.Mode?

    private var pickerFilter: PHPickerFilter {
        model.canSendVideos ? .any(of: [.images, .videos]) : .images
    }

    var body: some View {
        Menu {
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button("Take Photo", systemImage: "camera") { cameraMode = .photo }
                if model.canSendVideos {
                    Button("Record Video", systemImage: "video") { cameraMode = .video }
                }
            }
            Button(model.canSendVideos ? "Choose Photo or Video" : "Choose Photo", systemImage: "photo.on.rectangle") {
                choosing = true
            }
        } label: {
            label()
        }
        .disabled(words.room == 0)
        // .current: as it's stored. The default can have the system convert
        // each HEIC first, and PhotoPrep/VideoExporter handle their own formats.
        .photosPicker(isPresented: $choosing, selection: $chosen, maxSelectionCount: max(1, words.room), matching: pickerFilter, preferredItemEncoding: .current)
        .onChange(of: chosen) {
            let items = chosen
            guard !items.isEmpty else { return }
            chosen = []
            words.addPickerItems(items, model: model)
        }
        .fullScreenCover(item: $cameraMode) { mode in
            CameraPicker(
                mode: mode,
                onPhoto: { image in
                    // Encoding a full-size photo takes a moment too, so not on the main thread.
                    words.add([{ image.jpegData(compressionQuality: 1) }], model: model)
                },
                onVideo: { url in
                    words.addVideoFile(url, name: "recording.mp4", model: model)
                }
            )
            .ignoresSafeArea()
        }
    }
}

/// The photos and videos waiting to go, each with a button to take it out.
struct PhotoStrip: View {
    var words: PhotoWords

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(words.photos.wrappedValue) { photo in
                    PhotoStripTile(photo: photo) {
                        words.remove(photo)
                    }
                }
                ForEach(0..<words.adding.wrappedValue, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        // A fill, not a background colour: a Form's row is already that, and the tile vanished.
                        .fill(Color(.tertiarySystemFill))
                        .frame(width: 64, height: 64)
                        .overlay { ProgressView() }
                        .accessibilityLabel("Preparing attachment")
                }
            }
        }
    }
}

private struct PhotoStripTile: View {
    let photo: PickedPhoto
    let onRemove: () -> Void

    var body: some View {
        Image(uiImage: photo.thumbnail)
            .resizable()
            .scaledToFill()
            .frame(width: 64, height: 64)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                if let progress = photo.uploadProgress, progress.done < progress.total {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(.black.opacity(0.45))
                        .overlay {
                            VStack(spacing: 2) {
                                ProgressView()
                                    .tint(.white)
                                    .scaleEffect(0.75)
                                if progress.total > 1 {
                                    Text("\(progress.done)/\(progress.total)")
                                        .font(.caption2.monospacedDigit().weight(.semibold))
                                        .foregroundStyle(.white)
                                }
                            }
                        }
                }
            }
            .overlay(alignment: .bottomLeading) {
                if let duration = photo.duration {
                    HStack(spacing: 2) {
                        Image(systemName: "play.fill")
                            .font(.system(size: 7))
                        Text(VideoPrep.formatDuration(duration))
                            .font(.system(size: 10, weight: .semibold).monospacedDigit())
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1.5)
                    .background(.black.opacity(0.65), in: Capsule())
                    .padding(3)
                }
            }
            .overlay(alignment: .topTrailing) {
                Button(action: onRemove) {
                    Image(systemName: "xmark.circle.fill")
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white, .black.opacity(0.6))
                        .font(.system(size: 20))
                        .padding(3)
                }
                .accessibilityLabel(photo.isVideo ? "Remove video" : "Remove photo")
            }
            .accessibilityLabel(photo.isVideo ? "Video to send" : "Photo to send")
    }
}

/// The system camera for taking a photo or recording a video.
private struct CameraPicker: UIViewControllerRepresentable {
    enum Mode: String, Identifiable {
        case photo
        case video
        var id: String { rawValue }
    }

    var mode: Mode
    var onPhoto: (UIImage) -> Void
    var onVideo: (URL) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        switch mode {
        case .photo:
            picker.mediaTypes = [UTType.image.identifier]
            picker.cameraCaptureMode = .photo
        case .video:
            picker.mediaTypes = [UTType.movie.identifier]
            picker.cameraCaptureMode = .video
            // Capture full resolution so VideoExporter downscales cleanly to 720p/540p
            // (.typeMedium captures 480x360, which leaves short recordings soft).
            picker.videoQuality = .typeHigh
        }
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let url = info[.mediaURL] as? URL, let copy = try? VideoExporter.copyCameraMovie(from: url) {
                parent.onVideo(copy)
            } else if let image = info[.originalImage] as? UIImage {
                parent.onPhoto(image)
            }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
