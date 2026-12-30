import SwiftUI

struct NearbyView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var textSize
    @State private var headerHeight: CGFloat = 0
    private var columns: Int { textSize.isAccessibilitySize ? 1 : 2 }

    var body: some View {
        let rows = model.nearbyRows
        let lines = model.sort == .distance ? [] : model.sort == .line ? Logic.lineCards(rows) : rows.map { LineCard(route: $0.lines[0].route, rows: [$0]) }
        GeometryReader { screen in
            ScrollViewReader { scroller in
                let land = { (id: String) in
                    Task { // once the list has its new rows and the search has closed
                        try? await Task.sleep(for: .milliseconds(400))
                        withAnimation { scroller.scrollTo(id, anchor: UnitPoint(x: 0, y: headerHeight / max(1, screen.size.height))) }
                    }
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
                        Section {
                            Color.clear.frame(height: 1).id("start")
                            VStack(alignment: .leading, spacing: 12) {
                                if model.origin != nil, model.sort == .distance {
                                    Toggle("Only the closest stop for each line", isOn: Binding { model.closestOnly } set: { model.setClosestOnly($0) }).font(.subheadline).tint(.ink)
                                }
                                Note(text: model.nearbyStatus(rows))
                                if model.locationDenied, model.origin == nil { SettingsButton() }
                                if model.origin != nil { AlertPanel(alerts: Logic.wideAlerts(model.board?.alerts ?? [], for: rows)) }
                            }.padding(.horizontal, 12).padding(.top, 12)
                            if model.sort != .distance {
                                ForEach(Array(stride(from: 0, to: lines.count, by: columns)), id: \.self) { i in
                                    Color.clear.frame(height: i == 0 ? 12 : 8).id("cards \(i / columns)")
                                    LineCardRow(cards: lines, start: i, columns: columns) { model.showOnMap($0) }.padding(.horizontal, 12)
                                }
                            } else { ForEach(rows) { row in
                                // Scrolling lands on this, just above the card, clear of the pinned controls.
                                Color.clear.frame(height: 12).id("top \(row.stop.code)")
                                StopCard(row: row) { model.showOnMap(row.stop) }.padding(.horizontal, 12)
                            } }
                            AboutNotes().padding(.horizontal, 12).padding(.bottom, 24)
                        } header: {
                            NearbyControls()
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headerHeight = $0 }
                        }
                    }
                }
                .scrollDismissesKeyboard(.immediately)
                .refreshable { await model.refreshNow() }
                .onChange(of: model.scrollTarget?.count) {
                    guard let code = model.scrollTarget?.code else { return }
                    let card = lines.firstIndex { $0.rows.contains { $0.stop.code == code } }
                    _ = land(card.map { "cards \($0 / columns)" } ?? "top \(code)")
                }
                .onChange(of: model.restarts) { _ = land("start") }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) { TopBar() }
        .background(Color.page)
    }

}

struct SettingsButton: View {
    @Environment(\.openURL) private var openURL
    var body: some View { Button("Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }.buttonStyle(BoxButton()) }
}

/// Search and sort stay in reach while the list scrolls.
struct NearbyControls: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""
    @State private var matches: [Place] = []
    @State private var searched = ""
    @FocusState private var typing: Bool

    private var searching: Bool { typing && !query.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                HStack(spacing: 0) {
                    TextField("Address or intersection", text: $query, prompt: Text(model.origin?.label ?? "Address or intersection").foregroundStyle(Color.soft))
                        .font(.subheadline).focused($typing).submitLabel(.search).autocorrectionDisabled().textInputAutocapitalization(.never)
                        .padding(.leading, 12).frame(minHeight: 44)
                        .onSubmit { Task { await find(wait: false); if let first = matches.first { go(first) } } }
                    if typing { Button { query = ""; typing = false } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Color.soft).frame(width: 40, height: 44) }.accessibilityLabel("Cancel search") }
                }.card(.edge)
                if !typing {
                    Button(model.locating ? "Locating…" : "Use my location") { model.useMyLocation() }.buttonStyle(BoxButton(selected: true)).fixedSize().disabled(model.locating)
                }
            }
            if searching { results } else if model.origin != nil {
                HStack(spacing: 6) {
                    ForEach(SortOrder.allCases, id: \.self) { s in
                        Button(s.rawValue) { model.setSort(s) }.buttonStyle(BoxButton(selected: model.sort == s, padding: 12)).accessibilityAddTraits(model.sort == s ? .isSelected : [])
                    }
                    Spacer(minLength: 0)
                    Menu {
                        Picker("Distance", selection: Binding { model.radius } set: { model.setRadius($0) }) { ForEach(AppModel.radii, id: \.metres) { Text($0.name).tag($0.metres) } }
                    } label: {
                        HStack(spacing: 3) { Text(AppModel.radii.first { $0.metres == model.radius }?.name ?? ""); Image(systemName: "chevron.down").imageScale(.small) }
                            .font(.footnote.weight(.semibold)).foregroundStyle(Color.ink).frame(minHeight: 44)
                    }.accessibilityLabel("How far to look").accessibilityValue(AppModel.radii.first { $0.metres == model.radius }?.name ?? "")
                }.lineLimit(1).minimumScaleFactor(0.8)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Color.page)
        .overlay(alignment: .bottom) { if model.origin != nil { Rule() } }
        .task(id: query) { await find(wait: true) }
    }

    private var results: some View {
        VStack(spacing: 0) {
            ForEach(Array(matches.enumerated()), id: \.offset) { i, m in
                if i > 0 { Rule() }
                Button { go(m) } label: {
                    HStack { Text(m.name).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading); Spacer(); Text(m.kind).font(.footnote).foregroundStyle(Color.soft) }
                        .foregroundStyle(Color.ink).padding(.horizontal, 12).frame(minHeight: 44).contentShape(.rect)
                }.buttonStyle(.plain)
            }
            if matches.isEmpty, searched == query { Note(text: "Nothing in San Francisco matches that. Try a street name.").padding(12) }
        }.card(.edge)
    }

    private func find(wait: Bool) async {
        let q = query
        guard !q.trimmingCharacters(in: .whitespaces).isEmpty else { matches = []; return }
        let stops = Logic.searchStops(model.stops, q)
        matches = Logic.mergeMatches(q, stops, [])
        if wait { try? await Task.sleep(for: .milliseconds(400)) }
        guard !Task.isCancelled else { return }
        let places = (try? await API.places(q)) ?? [] // offline: stops still work
        guard !Task.isCancelled, q == query else { return }
        matches = Logic.mergeMatches(q, stops, places)
        searched = q
    }
    private func go(_ place: Place) {
        query = ""
        typing = false
        model.choose(lat: place.lat, lon: place.lon, name: place.name)
    }
}

/// The top of a card about one line.
struct CardHead<Trailing: View>: View {
    let route: Route
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack(spacing: 0) {
            RouteBadge(route: route).padding(.trailing, 8)
            Text(Logic.lineName(route.long).replacingOccurrences(of: "-", with: "-\u{200B}")).font(.subheadline.weight(.bold)).multilineTextAlignment(.leading).lineLimit(3).minimumScaleFactor(0.8)
            Spacer(minLength: 0)
            trailing
        }.padding(.leading, 12).padding(.trailing, 2).frame(maxWidth: .infinity, minHeight: 56, alignment: .leading).background(Color.cardHead)
    }
}

struct CardLabel: View {
    let dir: Int, first: Arrival?
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) { name; Spacer(minLength: 0); pill }
            VStack(alignment: .leading, spacing: 3) { name; pill }
        }
    }
    private var name: some View { Text(directionName(dir)).font(.caption2.weight(.bold)).tracking(0.6).textCase(.uppercase).foregroundStyle(Color.soft).lineLimit(1) }
    @ViewBuilder private var pill: some View { if let first { StatusPill(live: first.live) } }
}

/// Cards side by side, the same height.
struct LineCardRow: View {
    let cards: [LineCard], start: Int, columns: Int
    let onName: (Stop) -> Void
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            ForEach(start..<start + columns, id: \.self) { n in
                if n < cards.count { LineCardView(card: cards[n], onName: onName) } else { Color.clear }
            }
        }.fixedSize(horizontal: false, vertical: true)
    }
}

/// A line as a card, at its closest stops. Soonest has a card for
/// each direction; Favorites adds the stops where the line is starred alone.
struct LineCardView: View {
    @Environment(AppModel.self) private var model
    let card: LineCard
    let onName: (Stop) -> Void
    var body: some View {
        let r = model.route(card.route)
        VStack(alignment: .leading, spacing: 0) {
            CardHead(route: r) { StarButton(key: Logic.wholeLine(card.route), what: "the whole \(r.name) line").padding(.leading, -4) }
            ForEach(card.rows) { row in
                Rule()
                direction(row, row.lines.first ?? row.idle[0], r)
            }
            Spacer(minLength: 0)
        }.foregroundStyle(Color.ink).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).card()
    }

    @ViewBuilder private func direction(_ row: StopRow, _ line: Line, _ r: Route) -> some View {
        let key = Logic.lineKey(row.stop.code, line), open = model.ahead[key], first = line.times.first
        let notices = Logic.stopAlerts(model.board?.alerts ?? [], at: row)
        VStack(alignment: .leading, spacing: 3) {
            if let first { Button { model.toggleAhead(key) } label: {
                VStack(alignment: .leading, spacing: 3) {
                    CardLabel(dir: line.dir, first: first)
                    HStack {
                        MinutesText(minutes: Logic.minutes(until: first.t, now: model.now))
                        Spacer(minLength: 2)
                        Image(systemName: "chevron.down").font(.footnote.weight(.bold)).foregroundStyle(Color.soft).rotationEffect(.degrees(open == nil ? 0 : 180))
                    }
                    if line.times.count > 1 {
                        Text("then " + line.times.dropFirst().map { String(Logic.minutes(until: $0.t, now: model.now)) }.joined(separator: ", ")).font(.caption).monospacedDigit().foregroundStyle(Color.soft)
                    }
                }.contentShape(.rect)
            }.buttonStyle(.plain).accessibilityHint(open == nil ? "Shows the stops ahead on the \(r.name)" : "Hides the stops ahead") } else {
                CardLabel(dir: line.dir, first: nil)
                Text("None soon").font(.subheadline.weight(.semibold)).foregroundStyle(Color.soft)
            }
            HStack(spacing: 0) { Button { onName(row.stop) } label: {
                HStack(spacing: 6) {
                    if model.tab == .nearby, model.chosen == row.stop.code { Circle().fill(Color.picked).overlay { Circle().strokeBorder(Color.ink, lineWidth: 2) }.frame(width: 12, height: 12) }
                    Text(row.stop.name).font(.footnote.weight(.semibold)).multilineTextAlignment(.leading)
                }.frame(minHeight: 30).contentShape(.rect)
            }.buttonStyle(.plain).accessibilityHint(model.tab == .nearby ? "Shows it on the map" : "Shows departures near here")
                if row.starredHere {
                    Spacer(minLength: 0)
                    StarButton(key: key, what: "\(r.name) \(directionName(line.dir)) at \(row.stop.name)").padding(.trailing, -12)
                }
            }
            if let dist = row.dist {
                HStack(spacing: 0) { Text("\(Logic.distanceText(dist)), "); WalkLink(stop: row.stop, dist: dist) }.font(.caption).foregroundStyle(Color.soft)
            }
            if !notices.isEmpty { StopNotices(alerts: notices).padding(.top, 6) }
        }.padding(12)
        if let open { AheadList(ahead: open, leading: 12, trailing: 12) }
    }
}
