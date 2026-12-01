import SwiftUI
import ThreadbearKit
import UIKit

/// Floating bottom toasts over the inbox and threads: the undo pill after an
/// archive or hibernate, stacked cleanly above ConnectionToast if both show.
struct BottomToasts: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 8) {
            UndoToast()
            ConnectionToast()
        }
        // Inside a thread (for example after archiving a nested thread), sit
        // clear of the reply composer bar at the bottom.
        .padding(.bottom, model.threadOpen ? 68 : 12)
        .animation(Juice.reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.28), value: model.threadOpen)
    }
}

/// A bottom capsule shown after archiving or hibernating a thread, with an
/// Undo button and swipe-to-dismiss.
struct UndoToast: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @State private var dragOffset: CGSize = .zero
    @State private var dragging = false

    var body: some View {
        Group {
            if let notice = model.undoNotice {
                pill(notice)
                    .id(notice.id)
                    .offset(x: dragOffset.width, y: dragOffset.height)
                    .opacity(dragOpacity)
                    .gesture(dismissDrag)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .onAppear {
                        dragOffset = .zero
                        dragging = false
                        UIAccessibility.post(notification: .announcement, argument: notice.accessibilityLabel)
                    }
            }
        }
        .animation(reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.28), value: model.undoNotice?.id)
    }

    private func pill(_ notice: UndoNotice) -> some View {
        HStack(spacing: 10) {
            Image(systemName: notice.symbol)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(iconColor(for: notice.kind))
                .frame(width: 20)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(notice.heading)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text(notice.displayTitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(notice.accessibilityLabel)

            Rectangle()
                .fill(Look.tile)
                .frame(width: 1, height: 22)
                .accessibilityHidden(true)

            Button {
                model.undoLastAction()
            } label: {
                Text("Undo")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(notice.undoAccessibilityHint)
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: Capsule())
        .overlay {
            Capsule()
                .strokeBorder(Color.primary.opacity(scheme == .dark ? 0.14 : 0.08), lineWidth: 1)
        }
        .shadow(color: .black.opacity(scheme == .dark ? 0.35 : 0.12), radius: 12, y: 4)
        .frame(maxWidth: 420)
        .padding(.horizontal, 16)
    }

    private func iconColor(for kind: UndoNotice.Kind) -> Color {
        switch kind {
        case .archived: .brown
        case .hibernated: .indigo
        }
    }

    private var dragOpacity: Double {
        let horizontal = abs(dragOffset.width) / 140
        let downward = max(0, dragOffset.height) / 70
        let progress = min(1, max(horizontal, downward))
        return max(0.35, 1 - progress * 0.65)
    }

    private var dismissDrag: some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                if !dragging {
                    dragging = true
                    model.pauseUndoDismiss(true)
                }
                let x = value.translation.width
                let y = value.translation.height < 0 ? value.translation.height * 0.2 : value.translation.height
                dragOffset = CGSize(width: x, height: y)
            }
            .onEnded { value in
                dragging = false
                let dismissDown = value.translation.height > 28 || value.predictedEndTranslation.height > 56
                let dismissSide = abs(value.translation.width) > 64 || abs(value.predictedEndTranslation.width) > 110
                if dismissDown || dismissSide {
                    model.dismissUndoNotice()
                    dragOffset = .zero
                } else {
                    withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.25)) {
                        dragOffset = .zero
                    }
                    model.pauseUndoDismiss(false)
                }
            }
    }
}
