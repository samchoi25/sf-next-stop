import SwiftUI

/// The bar at the top of every tab.
struct TopBar: View {
    @Environment(AppModel.self) private var model
    @State private var mapOpen = false
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "bus.fill").foregroundStyle(.white).frame(width: 36, height: 36).background(Color.ink, in: .rect(cornerRadius: 4)).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 0) {
                Text("San Francisco").font(.caption2.weight(.semibold)).tracking(1.2).textCase(.uppercase).foregroundStyle(Color.soft)
                Text("SF Next Stop").font(.headline.weight(.bold)).accessibilityAddTraits(.isHeader)
            }
            Spacer()
            Button("Map") { mapOpen = true }.buttonStyle(BoxButton(padding: 16)).disabled(model.stops.isEmpty)
        }
        .foregroundStyle(Color.ink)
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Color.card.ignoresSafeArea(edges: .top))
        .overlay(alignment: .bottom) { Rule() }
        .fullScreenCover(isPresented: $mapOpen) { FullMapView() }
    }
}

/// Buses are outlined, rapid and express ones solid; rail and cable cars keep their own colours.
struct RouteBadge: View {
    let route: Route
    var small = false
    private var bus: Bool { (route.type ?? 3) == 3 }
    private var rapid: Bool { bus && (route.name.hasSuffix("R") || route.name.hasSuffix("X")) }
    var body: some View {
        Text(route.name)
            .font((small || route.name.count > 3 ? Font.footnote : .subheadline).weight(.bold)).monospacedDigit().lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 6)
            .frame(minWidth: small ? 38 : 44, minHeight: small ? 26 : 32)
            .foregroundStyle(bus ? (rapid ? .white : Color.ink) : Color(hex: route.text))
            .background(bus ? (rapid ? Color.ink : .card) : Color(hex: route.color), in: .rect(cornerRadius: 3))
            .overlay { if bus { RoundedRectangle(cornerRadius: 3).strokeBorder(Color.ink, lineWidth: 1.5) } }
            .accessibilityLabel("Line \(route.name)")
    }
}

struct StatusPill: View {
    let live: Bool
    var body: some View {
        Text(live ? "Live" : "Scheduled")
            .font(.caption2.weight(.semibold)).lineLimit(1).fixedSize()
            .padding(.horizontal, 8).padding(.vertical, 2)
            .foregroundStyle(live ? Color.live : .soft)
            .background(live ? Color.liveFill : .card, in: .capsule)
            .overlay { Capsule().strokeBorder(live ? Color.liveEdge : .edge) }
    }
}

struct StarButton: View {
    @Environment(AppModel.self) private var model
    let key: String, what: String
    var body: some View {
        let on = model.isFavorite(key)
        Button { model.toggleFavorite(key) } label: {
            ZStack {
                Image(systemName: "star.fill").foregroundStyle(on ? Color.star : .clear)
                Image(systemName: "star").foregroundStyle(on ? Color.ink : .soft)
            }
            .frame(width: 40, height: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.vertical, -11)
        .accessibilityLabel("Favorite \(what)")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

struct MinutesText: View {
    let minutes: Int
    var lead = false
    var body: some View {
        (Text(minutes == 0 ? "Now" : "\(minutes)").font((lead ? Font.title : .title2).weight(.bold)) + Text(minutes == 0 ? "" : " min").font(.caption.weight(.semibold)).foregroundColor(.soft))
            .monospacedDigit().lineLimit(1).fixedSize()
            .accessibilityLabel(minutes == 0 ? "Now" : "\(minutes) minutes")
    }
}

func directionName(_ dir: Int) -> String { dir == 1 ? "Inbound" : "Outbound" }

/// Distance and a walking time that opens directions in a maps app.
struct WalkLink: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var asking = false
    let stop: Stop, dist: Double
    var body: some View {
        let walk = Logic.walkMinutes(dist)
        Button { asking = true } label: { Text("\(walk) min walk").underline().foregroundStyle(Color.link).frame(minHeight: 32).contentShape(.rect) }
            .buttonStyle(.plain)
            .padding(.vertical, -8)
            .accessibilityHint("Choose a maps app for directions to \(stop.name)")
            .confirmationDialog("Walk to \(stop.name)", isPresented: $asking, titleVisibility: .visible) {
                if let origin = model.origin {
                    let urls = Logic.walkingURLs(from: origin, to: stop)
                    Button("Apple Maps") { openURL(urls.apple) }
                    Button("Google Maps") { openURL(urls.google) }
                }
            } message: { Text("About \(walk) min, \(Logic.distanceText(dist))") }
    }
}

/// One line at a stop. Tapping it shows the stops ahead.
struct LineRow<Below: View>: View {
    @Environment(AppModel.self) private var model
    let row: StopRow, line: Line
    var leads = false
    @ViewBuilder var below: Below

    private var key: String { Logic.lineKey(row.stop.code, line) }

    var body: some View {
        let r = model.route(line.route), open = model.ahead[key]
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        RouteBadge(route: r)
                        if leads {
                            Text("Next").font(.caption2.weight(.bold)).tracking(0.8).textCase(.uppercase)
                                .padding(.horizontal, 6).padding(.vertical, 1).foregroundStyle(.white).background(Color.link, in: .rect(cornerRadius: 2))
                        }
                    }.frame(minWidth: 48, alignment: .leading)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 0) {
                            Text(line.times.first.flatMap { $0.dest }?.replacingOccurrences(of: "/", with: "/\u{200B}") ?? Logic.lineName(r.long)).font(.callout.weight(.semibold))
                            star(r)
                        }
                        Text(line.times.isEmpty ? "\(directionName(line.dir)), nothing due in the next 90 minutes" : directionName(line.dir)).font(.footnote).foregroundStyle(Color.soft)
                        if let first = line.times.first { StatusPill(live: first.live) }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    if let first = line.times.first {
                        Button { model.toggleAhead(key) } label: {
                            HStack(spacing: 10) {
                                VStack(alignment: .trailing, spacing: 2) {
                                    MinutesText(minutes: Logic.minutes(until: first.t, now: model.now), lead: leads)
                                    if line.times.count > 1 {
                                        Text("then " + line.times.dropFirst().map { String(Logic.minutes(until: $0.t, now: model.now)) }.joined(separator: ", "))
                                            .font(.caption).monospacedDigit().foregroundStyle(Color.soft)
                                    }
                                }
                                Image(systemName: "chevron.down").font(.footnote.weight(.bold)).foregroundStyle(Color.soft).rotationEffect(.degrees(open == nil ? 0 : 180))
                            }.contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint(open == nil ? "Shows the stops ahead on the \(r.name)" : "Hides the stops ahead")
                    }
                }
                below.padding(.leading, 60)
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            .background(leads ? Color.tintRow : .card)
            .overlay(alignment: .leading) { if leads { Color.link.frame(width: 4) } }
            .contentShape(.rect)
            .onTapGesture { if !line.times.isEmpty { model.toggleAhead(key) } }
            if let open { AheadList(ahead: open) }
        }
        .foregroundStyle(Color.ink)
    }

    /// Where the line leads, its star is for the whole line. Under a stop, it's for the line there.
    private func star(_ r: Route) -> some View {
        row.byLine ? StarButton(key: Logic.wholeLine(line.route), what: "the whole \(r.name) line")
            : StarButton(key: key, what: "\(r.name) \(directionName(line.dir)) at \(row.stop.name)")
    }
}

struct AheadList: View {
    @Environment(AppModel.self) private var model
    let ahead: AppModel.Ahead
    var body: some View {
        let left = ahead.stops?.filter { $0.t > model.now - 30_000 }
        VStack(spacing: 0) {
            Rule()
            if let left, !left.isEmpty {
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(left, id: \.self) { s in
                            Button { model.choose(lat: s.lat, lon: s.lon, name: s.name) } label: {
                                HStack {
                                    Text(s.name).font(.subheadline).multilineTextAlignment(.leading)
                                    Spacer()
                                    Text("\(Logic.minutes(until: s.t, now: model.now)) min").font(.footnote.weight(s.live ? .semibold : .regular)).monospacedDigit().foregroundStyle(s.live ? Color.live : .soft)
                                }
                                .padding(.leading, 74).padding(.trailing, 14).frame(minHeight: 44).contentShape(.rect)
                            }.buttonStyle(.plain).accessibilityHint("Shows departures near here")
                        }
                    }
                }
                .frame(height: min(220, CGFloat(left.count) * 44))
            } else {
                Text(left != nil ? "No more stops after this one." : ahead.failed ? "Couldn't load the stops ahead. Close and reopen this line to try again." : "Loading stops…")
                    .font(.footnote).foregroundStyle(Color.soft).frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 74).padding(.trailing, 14).padding(.vertical, 12)
            }
        }
    }
}

struct AlertRow: View {
    @Environment(AppModel.self) private var model
    let alert: ServiceAlert
    var body: some View {
        // Many notices already start with their line numbers; don't say it twice.
        let said = alert.routes.first.map { alert.text.hasPrefix(model.route($0).name) } ?? true
        HStack(alignment: .top, spacing: 12) {
            if !said, alert.routes.count <= 4 { VStack(spacing: 4) { ForEach(alert.routes, id: \.self) { RouteBadge(route: model.route($0), small: true) } } }
            VStack(alignment: .leading, spacing: 2) {
                Text(alert.text)
                if !alert.detail.isEmpty { Text(alert.detail).foregroundStyle(Color.soft) }
            }.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
        }.accessibilityElement(children: .combine)
    }
}

/// Closed or moved stops, on the stop they're about.
struct StopNotices: View {
    let alerts: [ServiceAlert]
    var body: some View {
        VStack(alignment: .leading, spacing: 8) { ForEach(alerts) { AlertRow(alert: $0) } }
            .padding(.horizontal, 12).padding(.vertical, 8).card(.warnEdge, fill: .warnFill)
    }
}

/// Notices about a whole line. Long lists start short.
struct AlertPanel: View {
    let alerts: [ServiceAlert]
    @State private var all = false
    var body: some View {
        if !alerts.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("Service alerts").font(.subheadline.weight(.bold)).padding(.horizontal, 14).padding(.vertical, 10).frame(maxWidth: .infinity, alignment: .leading).background(Color.cardHead)
                ForEach(all ? alerts : Array(alerts.prefix(3))) { a in Rule(); AlertRow(alert: a).padding(.horizontal, 14).padding(.vertical, 10) }
                if alerts.count > 3 {
                    Rule()
                    Button(all ? "Show fewer" : "Show all \(alerts.count)") { all.toggle() }.font(.subheadline.weight(.semibold)).foregroundStyle(Color.link).padding(.horizontal, 14).frame(minHeight: 44)
                }
            }.foregroundStyle(Color.ink).card()
        }
    }
}

/// A stop and what's due there, or in the by-line views, a line and its closest stop.
struct StopCard: View {
    @Environment(AppModel.self) private var model
    let row: StopRow
    var onName: () -> Void

    var body: some View {
        let on = model.tab == .nearby && model.chosen == row.stop.code
        let notices = Logic.stopAlerts(model.board?.alerts ?? [], at: row)
        VStack(alignment: .leading, spacing: 0) {
            if row.byLine, let line = row.lines.first ?? row.idle.first {
                LineRow(row: row, line: line) {
                    VStack(alignment: .leading, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) { name(on, .footnote.weight(.semibold)); meta }
                        if !notices.isEmpty { StopNotices(alerts: notices) }
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 0) { name(on, .title3.weight(.bold)); StarButton(key: row.stop.code, what: "all of \(row.stop.name), stop \(row.stop.code)") }
                    meta
                }
                .padding(.horizontal, 14).padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading).background(Color.cardHead)
                if !notices.isEmpty { StopNotices(alerts: notices).padding(.horizontal, 14).padding(.bottom, 12).frame(maxWidth: .infinity, alignment: .leading).background(Color.cardHead) }
                ForEach(row.lines + row.idle, id: \.serviceKey) { line in
                    Rule()
                    LineRow(row: row, line: line, leads: row.lines.count > 1 && line.serviceKey == row.lines[0].serviceKey) { EmptyView() }
                }
                if row.known, row.lines.isEmpty, row.idle.isEmpty {
                    Rule()
                    Text("Nothing due in the next 90 minutes.").font(.subheadline).foregroundStyle(Color.soft).padding(14)
                }
            }
        }
        .foregroundStyle(Color.ink)
        .card(on ? .ink : .rule)
    }

    private func name(_ on: Bool, _ font: Font) -> some View {
        Button(action: onName) {
            HStack(spacing: 6) {
                if on { Circle().fill(Color.picked).overlay { Circle().strokeBorder(Color.ink, lineWidth: 2) }.frame(width: 13, height: 13) }
                Text(row.stop.name).font(font).multilineTextAlignment(.leading)
            }.contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? [.isHeader, .isSelected] : .isHeader)
        .accessibilityHint(model.tab == .nearby ? "Shows it on the map" : "Shows departures near here")
    }

    private var meta: some View {
        HStack(spacing: 0) {
            if let dist = row.dist {
                Text("\(Logic.distanceText(dist)), ")
                WalkLink(stop: row.stop, dist: dist)
                if !row.byLine { Text(", stop \(row.stop.code)") }
            } else { Text("Stop \(row.stop.code)") }
        }.font(.footnote).foregroundStyle(Color.soft)
    }
}

struct Note: View {
    let text: String
    var body: some View { if !text.isEmpty { Text(text).font(.subheadline).foregroundStyle(Color.soft).frame(maxWidth: .infinity, alignment: .leading) } }
}

struct AboutNotes: View {
    var body: some View {
        VStack(spacing: 10) {
            note("Privacy", [
                "Your exact location isn't sent to us. Our server only sees which stops you're looking at. What you type in the search box goes to our server to find matches and isn't stored.",
                "The maps come from Apple, which sees the area you're viewing. Opening directions shares your starting point with the maps app you pick. Favorites stay on this phone.",
            ])
            note("About the data", [
                "Unofficial app, not affiliated with SFMTA. Schedules from SFMTA, live predictions from 511.org, addresses from DataSF.",
                "Reproduced with permission granted by the City and County of San Francisco. The information has been provided by means of a nonexclusive, limited, and revocable license granted by the City and County of San Francisco.",
                "The City and County of San Francisco does not guarantee the accuracy, adequacy, completeness or usefulness of any information. The City and County of San Francisco provides this information \"as is,\" without warranty of any kind, express or implied, including but not limited to warranties of merchantability or fitness for a particular purpose, and assumes no responsibility for anyone's use of the information.",
                "The SFMTA and its employees, officers, directors and agents shall not be liable for damages of any kind arising from the use of the data or this app.",
            ])
        }.padding(.top, 28)
    }
    private func note(_ title: String, _ paragraphs: [String]) -> some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 10) { ForEach(paragraphs, id: \.self) { Text($0) } }.font(.footnote).foregroundStyle(Color.soft).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
        } label: { Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Color.ink).frame(minHeight: 28) }
            .tint(.soft).padding(.horizontal, 14).padding(.vertical, 8).card()
    }
}
