import SwiftUI
import ThreadbearKit
import UIKit

/// A picture's chip among the words, as on the Mac (docs/protocol/threads.md,
/// "Pictures in a message"): a small rounded tag with the picture and
/// "Picture N", the marker the agent gets. In the composer it shows the
/// photo; in a message, the photo symbol, as the phone never gets a
/// message's pictures, only its words.
enum PhotoChip {
    /// Sizes from the font of the words around it, so it follows Dynamic Type.
    struct Metrics {
        let font: UIFont
        let labelFont: UIFont
        let height: CGFloat
        let icon: CGFloat
        let gap: CGFloat
        let trailing: CGFloat
        let radius: CGFloat

        init(font: UIFont) {
            self.font = font
            labelFont = .systemFont(ofSize: (font.pointSize * 0.87).rounded())
            height = labelFont.lineHeight.rounded(.up) + (font.pointSize * 0.27).rounded()
            icon = height - (font.pointSize * 0.4).rounded()
            gap = (height * 0.25).rounded()
            trailing = (height * 0.35).rounded()
            radius = (height * 0.28).rounded()
        }

        var inset: CGFloat { ((height - icon) / 2).rounded() }

        /// Where the chip's bottom sits under the baseline: centred on the
        /// capitals beside it.
        var baselineOffset: CGFloat { ((font.capHeight - height) / 2).rounded() }
    }

    static func label(_ number: Int, isVideo: Bool = false) -> String {
        isVideo ? "Video \(number)" : "Picture \(number)"
    }

    /// The chip drawn for `traits` (light or dark), with the thumbnail or else
    /// the photo/film symbol.
    static func image(number: Int, isVideo: Bool = false, thumbnail: UIImage?, metrics: Metrics, traits: UITraitCollection) -> UIImage {
        let dark = traits.userInterfaceStyle == .dark
        let secondary = UIColor.secondaryLabel.resolvedColor(with: traits)
        let label = NSAttributedString(string: Self.label(number, isVideo: isVideo), attributes: [.font: metrics.labelFont, .foregroundColor: secondary])
        let size = CGSize(width: (metrics.inset + metrics.icon + metrics.gap + label.size().width + metrics.trailing).rounded(.up), height: metrics.height)
        let format = UIGraphicsImageRendererFormat(for: traits)
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            let rect = CGRect(origin: .zero, size: size)
            let shape = UIBezierPath(roundedRect: rect.insetBy(dx: 0.25, dy: 0.25), cornerRadius: metrics.radius)
            UIColor(white: dark ? 1 : 0, alpha: dark ? 0.12 : 0.06).setFill()
            shape.fill()
            UIColor.separator.resolvedColor(with: traits).setStroke()
            shape.lineWidth = 0.5
            shape.stroke()
            let icon = CGRect(x: metrics.inset, y: (size.height - metrics.icon) / 2, width: metrics.icon, height: metrics.icon)
            if let thumbnail {
                // Filled into the square from the thumbnail's middle.
                UIBezierPath(roundedRect: icon, cornerRadius: max(2, (metrics.icon * 0.18).rounded())).addClip()
                let scale = max(icon.width / thumbnail.size.width, icon.height / thumbnail.size.height)
                let drawn = CGSize(width: thumbnail.size.width * scale, height: thumbnail.size.height * scale)
                thumbnail.draw(in: CGRect(x: icon.midX - drawn.width / 2, y: icon.midY - drawn.height / 2, width: drawn.width, height: drawn.height))
                if isVideo, let play = UIImage(systemName: "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: metrics.icon * 0.48))?
                    .withTintColor(.white, renderingMode: .alwaysOriginal) {
                    UIColor.black.withAlphaComponent(0.35).setFill()
                    UIRectFillUsingBlendMode(icon, .normal)
                    play.draw(in: CGRect(x: icon.midX - play.size.width / 2, y: icon.midY - play.size.height / 2,
                                         width: play.size.width, height: play.size.height))
                }
                UIGraphicsGetCurrentContext()?.resetClip()
            } else if let symbol = UIImage(systemName: isVideo ? "film" : "photo", withConfiguration: UIImage.SymbolConfiguration(pointSize: metrics.icon * 0.78))?
                .withTintColor(secondary, renderingMode: .alwaysOriginal) {
                symbol.draw(in: CGRect(x: icon.midX - symbol.size.width / 2, y: icon.midY - symbol.size.height / 2,
                                       width: symbol.size.width, height: symbol.size.height))
            }
            label.draw(at: CGPoint(x: icon.maxX + metrics.gap, y: ((size.height - label.size().height) / 2).rounded()))
        }
        return image.withRenderingMode(.alwaysOriginal)
    }

    /// A Notion card's, thread's or file's chip: its title, cut off if it's long.
    static func cardImage(title: String, symbolName: String, metrics: Metrics, traits: UITraitCollection) -> UIImage {
        let dark = traits.userInterfaceStyle == .dark
        let secondary = UIColor.secondaryLabel.resolvedColor(with: traits)
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let label = NSAttributedString(string: title, attributes: [.font: metrics.labelFont, .foregroundColor: secondary, .paragraphStyle: style])
        let words = min(220, label.size().width.rounded(.up))
        let size = CGSize(width: (metrics.inset + metrics.icon + metrics.gap + words + metrics.trailing).rounded(.up), height: metrics.height)
        let image = UIGraphicsImageRenderer(size: size, format: UIGraphicsImageRendererFormat(for: traits)).image { _ in
            let shape = UIBezierPath(roundedRect: CGRect(origin: .zero, size: size).insetBy(dx: 0.25, dy: 0.25), cornerRadius: metrics.radius)
            UIColor(white: dark ? 1 : 0, alpha: dark ? 0.12 : 0.06).setFill()
            shape.fill()
            UIColor.separator.resolvedColor(with: traits).setStroke()
            shape.lineWidth = 0.5
            shape.stroke()
            let icon = CGRect(x: metrics.inset, y: (size.height - metrics.icon) / 2, width: metrics.icon, height: metrics.icon)
            if let symbol = UIImage(systemName: symbolName, withConfiguration: UIImage.SymbolConfiguration(pointSize: metrics.icon * 0.78))?
                .withTintColor(secondary, renderingMode: .alwaysOriginal) {
                symbol.draw(in: CGRect(x: icon.midX - symbol.size.width / 2, y: icon.midY - symbol.size.height / 2,
                                       width: symbol.size.width, height: symbol.size.height))
            }
            let height = label.size().height
            label.draw(with: CGRect(x: icon.maxX + metrics.gap, y: ((size.height - height) / 2).rounded(), width: words, height: height),
                       options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], context: nil)
        }
        return image.withRenderingMode(.alwaysOriginal)
    }

    /// A pull request's, as its pill in a reply (PRPill.swift): the tab says it's one.
    private static func prImage(_ name: PRName, state: PRFact.State?, metrics: Metrics, traits: UITraitCollection) -> UIImage {
        let words = NSMutableAttributedString(string: name.label, attributes: [.font: metrics.labelFont, .foregroundColor: UIColor.label.resolvedColor(with: traits)])
        if let title = name.words {
            words.append(NSAttributedString(string: "  " + title, attributes: [.font: metrics.labelFont, .foregroundColor: UIColor.secondaryLabel.resolvedColor(with: traits)]))
        }
        let room = words.size()
        let tab = metrics.height
        let size = CGSize(width: (tab + metrics.gap + room.width + metrics.trailing).rounded(.up), height: metrics.height)
        let image = UIGraphicsImageRenderer(size: size, format: UIGraphicsImageRendererFormat(for: traits)).image { context in
            UIBezierPath(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: metrics.radius).addClip()
            UIColor.label.resolvedColor(with: traits).withAlphaComponent(0.09).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor(Look.pullRequest(state)).resolvedColor(with: traits).setFill()
            context.fill(CGRect(x: 0, y: 0, width: tab, height: size.height))
            PRMark.draw(in: CGRect(x: 0, y: 0, width: tab, height: size.height), height: size.height * 0.54) { mark, style in
                UIColor.white.setStroke()
                let path = UIBezierPath(cgPath: mark.cgPath)
                path.lineWidth = style.lineWidth
                path.lineCapStyle = style.lineCap
                path.lineJoinStyle = style.lineJoin
                path.stroke()
            }
            words.draw(at: CGPoint(x: tab + metrics.gap, y: ((size.height - room.height) / 2).rounded()))
        }
        return image.withRenderingMode(.alwaysOriginal)
    }

    static func cardImage(title: String, thread: Bool = false, metrics: Metrics, traits: UITraitCollection) -> UIImage {
        cardImage(title: title, symbolName: thread ? "bubble.left" : "square.text.square", metrics: metrics, traits: traits)
    }

    /// Backticked local video file paths (as the runner writes for phone videos
    /// and the Mac composer writes for dropped videos), drawn as film chips.
    private static let videoFilePattern = try! NSRegularExpression(pattern: #"`((?:~|/)[^`\n]+\.(?:mp4|mov|m4v))`"#, options: .caseInsensitive)

    private struct InlineChip {
        let range: NSRange
        let title: String
        let symbol: String
        var pr: PRRef?
    }

    private static func findInlineChips(in words: String) -> [InlineChip] {
        let mentions = CardMentions.find(in: words).map {
            InlineChip(range: $0.range, title: $0.title, symbol: $0.isThread ? "bubble.left" : "square.text.square", pr: $0.pr)
        }
        var all = mentions
        let ns = words as NSString
        for match in videoFilePattern.matches(in: words, range: NSRange(location: 0, length: ns.length)) {
            let overlaps = mentions.contains { NSIntersectionRange($0.range, match.range).length > 0 }
            if overlaps { continue }
            let path = ns.substring(with: match.range(at: 1))
            let name = (path as NSString).lastPathComponent
            if !name.isEmpty {
                all.append(InlineChip(range: match.range, title: name, symbol: "film"))
            }
        }
        return all.sorted { $0.range.location < $1.range.location }
    }

    /// A message's words with its `[Picture N]`, `[Video N]`, Notion cards and
    /// backticked local video file paths drawn as chips.
    /// `prs`: what's known of the pull requests in it, by their addresses.
    static func text(_ message: String, font: UIFont, traits: UITraitCollection, prs: [String: PRFact] = [:]) -> Text {
        let pieces = InlinePictures.pieces(message)
        let hasMedia = pieces.contains {
            switch $0 {
            case .picture, .video: true
            case .words: false
            }
        }
        let allChips = findInlineChips(in: message)
        guard hasMedia || !allChips.isEmpty else { return Text(verbatim: message) }
        let metrics = Metrics(font: font)
        var out = Text(verbatim: "")
        for piece in pieces {
            switch piece {
            case .words(let words):
                let ns = words as NSString
                var last = 0
                for item in findInlineChips(in: words) {
                    let before = ns.substring(with: NSRange(location: last, length: item.range.location - last))
                    let image = item.pr.map { prImage(PRName(chip: item.title, pr: $0), state: prs[$0.url]?.state, metrics: metrics, traits: traits) }
                        ?? cardImage(title: item.title, symbolName: item.symbol, metrics: metrics, traits: traits)
                    let chip = Text(Image(uiImage: image))
                        .baselineOffset(metrics.baselineOffset)
                    out = Text("\(out)\(Text(verbatim: before))\(chip)")
                    last = NSMaxRange(item.range)
                }
                out = Text("\(out)\(Text(verbatim: ns.substring(from: last)))")
            case .picture(let number):
                let chip = Text(Image(uiImage: image(number: number, isVideo: false, thumbnail: nil, metrics: metrics, traits: traits)))
                    .baselineOffset(metrics.baselineOffset)
                out = Text("\(out)\(chip)")
            case .video(let number):
                let chip = Text(Image(uiImage: image(number: number, isVideo: true, thumbnail: nil, metrics: metrics, traits: traits)))
                    .baselineOffset(metrics.baselineOffset)
                out = Text("\(out)\(chip)")
            }
        }
        return out.accessibilityLabel(allChips.reversed().reduce(into: message) { words, item in
            words = (words as NSString).replacingCharacters(in: item.range, with: item.title)
        })
    }
}

/// A photo or video in the composer's words, the attachment behind a U+FFFC mark:
/// it carries its item, so the words and attachments are read straight off
/// the text, the k-th chip the k-th attachment.
// Not on the main actor, as the app's types are by default: TextKit's own
// initialisers it overrides aren't.
nonisolated final class PhotoChipAttachment: NSTextAttachment {
    let photoId: UUID
    /// Its 1-based number among photos (or among videos, when `isVideo`).
    let number: Int
    let isVideo: Bool

    @MainActor init(photo: PickedPhoto, number: Int, font: UIFont, traits: UITraitCollection) {
        photoId = photo.id
        self.number = number
        self.isVideo = photo.isVideo
        super.init(data: nil, ofType: nil)
        let metrics = PhotoChip.Metrics(font: font)
        let image = PhotoChip.image(number: number, isVideo: photo.isVideo, thumbnail: photo.thumbnail, metrics: metrics, traits: traits)
        self.image = image
        bounds = CGRect(x: 0, y: metrics.baselineOffset, width: image.size.width, height: image.size.height)
    }

    required init?(coder: NSCoder) { fatalError("not coded") }
}
