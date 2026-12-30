import SwiftUI

extension Color {
    init(hex: String) {
        let v = UInt32(hex, radix: 16) ?? 0x444444
        self.init(.sRGB, red: Double(v >> 16 & 255) / 255, green: Double(v >> 8 & 255) / 255, blue: Double(v & 255) / 255)
    }
    static let page = Color(hex: "F6F5F1"), card = Color.white, cardHead = Color(hex: "FBFAF7")
    static let ink = Color(hex: "15181C"), soft = Color(hex: "525963")
    static let rule = Color(hex: "D8D6CE"), edge = Color(hex: "B6B3A9")
    static let link = Color(hex: "0A5484"), tintRow = Color(hex: "E6F0F7")
    static let live = Color(hex: "1F5633"), liveFill = Color(hex: "EAF3EC"), liveEdge = Color(hex: "A9CFB3")
    static let warnFill = Color(hex: "FBE9E7"), warnEdge = Color(hex: "E2A8A2")
    static let picked = Color(hex: "FFD400"), star = Color(hex: "F2B600"), you = Color(hex: "D6006D")
}

extension View {
    /// The bordered white box that everything sits in.
    func card(_ edge: Color = .rule, fill: Color = .card) -> some View {
        background(fill).clipShape(.rect(cornerRadius: 4)).overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(edge) }
    }
    func sectionTitle() -> some View {
        font(.caption.weight(.bold)).tracking(1.2).textCase(.uppercase).foregroundStyle(Color.ink).accessibilityAddTraits(.isHeader)
    }
}

struct Rule: View { var color = Color.rule; var body: some View { color.frame(height: 1) } }

/// A boxed button; the selected one is black.
struct BoxButton: ButtonStyle {
    var selected = false
    var padding: CGFloat = 12
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .padding(.horizontal, padding)
            .frame(minHeight: 44)
            .foregroundStyle(selected ? Color.white : .ink)
            .card(selected ? .ink : .edge, fill: selected ? .ink : configuration.isPressed ? Color(hex: "EEEDE7") : .card)
            .opacity(selected && configuration.isPressed ? 0.8 : 1)
            .contentShape(.rect)
    }
}
