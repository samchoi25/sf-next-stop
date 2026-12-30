import MapKit
import SwiftUI

struct NearbyView: View {
    @Environment(AppModel.self) private var model
    @State private var target = MapTarget(region: .around(.init(latitude: 37.765, longitude: -122.44), radius: 400))
    @State private var headerHeight: CGFloat = 0

    var body: some View {
        let rows = model.nearbyRows, cards = model.boardCards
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
                        if !cards.isEmpty { ArrivalBoard(cards: cards).padding(.horizontal, 12).padding(.bottom, 4) }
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
                            ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                                // Scrolling lands on this, just above the card, clear of the pinned controls.
                                Color.clear.frame(height: i > 0 && row.byLine && row.lines.first?.route == rows[i - 1].lines.first?.route ? 3 : 12).id("top \(row.stop.code)")
                                StopCard(row: row) { pick(row.stop) }.padding(.horizontal, 12)
                            }
                            AboutNotes().padding(.horizontal, 12).padding(.bottom, 24)
                        } header: {
                            NearbyControls(rows: rows, target: target)
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headerHeight = $0 }
                        }
                    }
                }
                .scrollDismissesKeyboard(.immediately)
                .refreshable { await model.refreshNow() }
                .onChange(of: model.scrollTarget?.count) { if let code = model.scrollTarget?.code { _ = land("top \(code)") } }
                .onChange(of: model.restarts) { _ = land("start") }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) { TopBar() }
        .background(Color.page)
        .onChange(of: home, initial: true) { recenter() }
    }

    private struct Home: Equatable { let label: String?, lat: Double, lon: Double, radius: Double, located: Bool }
    /// Walking around shouldn't move a map someone has moved, but a new place or distance does.
    private var home: Home {
        let o = model.origin, fixed = o?.label != nil
        return Home(label: o?.label, lat: fixed ? o!.lat : 0, lon: fixed ? o!.lon : 0, radius: model.mapRadius, located: o != nil)
    }
    private func recenter() {
        guard let origin = model.origin else { return }
        target.move(to: .around(origin.coordinate, radius: model.mapRadius))
    }

    /// Marks a stop and brings it to the middle of the map. Again clears it.
    private func pick(_ stop: Stop) {
        withAnimation {
            if model.chosen == stop.code { model.chosen = nil; recenter() } else {
                model.chosen = stop.code
                target.move(to: .around(stop.coordinate, radius: model.mapRadius))
            }
        }
    }
}

extension MKCoordinateRegion {
    /// Everything within `radius`, but never so close that it loses its surroundings.
    static func around(_ center: CLLocationCoordinate2D, radius: Double) -> MKCoordinateRegion {
        let size = max(1200, radius * 2.24)
        return .init(center: center, latitudinalMeters: size, longitudinalMeters: size)
    }
}

struct SettingsButton: View {
    @Environment(\.openURL) private var openURL
    var body: some View { Button("Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }.buttonStyle(BoxButton()) }
}

/// Search, sort and the close-up map stay in reach while the list scrolls.
struct NearbyControls: View {
    @Environment(AppModel.self) private var model
    let rows: [StopRow]
    let target: MapTarget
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
                        Button(s.rawValue) { model.setSort(s) }.buttonStyle(BoxButton(selected: model.sort == s, padding: 9)).accessibilityAddTraits(model.sort == s ? .isSelected : [])
                    }
                    Spacer(minLength: 0)
                    Button(model.mapShown ? "Hide map" : "Show map") { model.mapShown.toggle() }.font(.footnote.weight(.semibold)).foregroundStyle(Color.link).frame(minHeight: 44)
                    Menu {
                        Picker("Distance", selection: Binding { model.radius } set: { model.setRadius($0) }) { ForEach(AppModel.radii, id: \.metres) { Text($0.name).tag($0.metres) } }
                    } label: {
                        HStack(spacing: 3) { Text(AppModel.radii.first { $0.metres == model.radius }?.name ?? ""); Image(systemName: "chevron.down").imageScale(.small) }
                            .font(.footnote.weight(.semibold)).foregroundStyle(Color.ink).frame(minHeight: 44)
                    }.accessibilityLabel("How far to look").accessibilityValue(AppModel.radii.first { $0.metres == model.radius }?.name ?? "")
                }.lineLimit(1).minimumScaleFactor(0.8)
                if model.mapShown { StopMap(target: target, listed: rows.map(\.stop)) { model.reveal($0) }.frame(height: 192).card() }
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

/// Your closest starred buses at a glance.
struct ArrivalBoard: View {
    @Environment(AppModel.self) private var model
    let cards: [BoardCard]
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Arrival board").sectionTitle()
                Spacer()
                Button { model.tab = .favorites } label: { Text("All favorites").font(.footnote).underline().foregroundStyle(Color.link).frame(minHeight: 44) }
            }
            if model.boardPlace == nil, cards.contains(where: \.whole) { Note(text: "Share your location to see your lines at the closest stops.") }
            Grid(horizontalSpacing: 8, verticalSpacing: 8) {
                ForEach(Array(stride(from: 0, to: cards.count, by: 2)), id: \.self) { i in
                    GridRow { card(cards[i]); if i + 1 < cards.count { card(cards[i + 1]) } }
                }
            }
        }.foregroundStyle(Color.ink).padding(.top, 4)
    }

    private func card(_ c: BoardCard) -> some View {
        let r = model.route(c.route)
        return Button { model.tab = .favorites } label: {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) { RouteBadge(route: r); Text(Logic.lineName(r.long)).font(.subheadline.weight(.bold)).multilineTextAlignment(.leading).lineLimit(2).minimumScaleFactor(0.8) }
                    .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 56, alignment: .leading).background(Color.cardHead)
                if let rows = c.rows {
                    ForEach(rows, id: \.self) { row in
                        let first = row.line?.times.first
                        Rule()
                        VStack(alignment: .leading, spacing: 3) {
                            HStack { Text(directionName(row.dir)).font(.caption2.weight(.bold)).tracking(0.6).textCase(.uppercase).foregroundStyle(Color.soft).lineLimit(1).minimumScaleFactor(0.8); Spacer(minLength: 2); if let first { StatusPill(live: first.live) } }
                            if let first { MinutesText(minutes: Logic.minutes(until: first.t, now: model.now)) } else { Text("None soon").font(.subheadline.weight(.semibold)).foregroundStyle(Color.soft) }
                            Text(row.stop.name).font(.caption).foregroundStyle(Color.soft).multilineTextAlignment(.leading)
                        }.padding(12)
                    }
                } else {
                    Rule()
                    Text(c.whole && model.boardPlace == nil ? "Needs your location" : model.boardError.isEmpty ? "Loading…" : "No times yet").font(.caption).foregroundStyle(Color.soft).padding(12)
                }
                Spacer(minLength: 0)
            }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).card()
        }.buttonStyle(.plain).accessibilityHint("Opens your favorites")
    }
}
