import SwiftUI

/// A tab's page: the bar on top, everything else scrolling under it.
struct Page<Content: View>: View {
    var refresh: () async -> Void = {}
    @ViewBuilder var content: Content
    var body: some View {
        ScrollView { VStack(alignment: .leading, spacing: 12) { content }.padding(.horizontal, 12).padding(.vertical, 16) }
            .refreshable { await refresh() }
            .safeAreaInset(edge: .top, spacing: 0) { TopBar() }
            .background(Color.page)
            .foregroundStyle(Color.ink)
    }
}

struct FavoritesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var textSize
    private var columns: Int { textSize.isAccessibilitySize ? 1 : 2 }
    var body: some View {
        let cards = model.favoriteCards, stops = model.favoriteStopRows, starred = !Logic.starredLines(model.favorites).isEmpty
        let moreCards = model.suggestedCards, moreStops = model.suggestedStopRows
        let anyLines = starred || !cards.isEmpty
        Page(refresh: model.refreshFavorites) {
            if model.favorites.isEmpty {
                Note(text: "No favorites yet.")
                Note(text: model.loadError.isEmpty ? model.boardError : model.loadError)
            } else {
                Note(text: !model.loadError.isEmpty ? model.loadError : !model.boardError.isEmpty ? model.boardError : model.board == nil && model.origin != nil ? "Loading departures…" : model.liveNote ?? "")
                AlertPanel(alerts: Logic.wideAlerts(model.board?.alerts ?? [], for: cards.flatMap(\.rows) + stops))
            }
            if anyLines { Text("Lines").sectionTitle().padding(.top, 8) }
            if model.origin == nil, starred || model.suggesting {
                locate(starred ? "To show the closest stop on your starred lines, share your location." : "To see lines and stops near you, share your location.")
            }
            grid(cards)
            if !stops.isEmpty {
                if anyLines || model.suggesting { Text("Stops").sectionTitle().padding(.top, 12) }
                ForEach(stops) { row in StopCard(row: row) { show(row.stop) } }
            }
            if !moreCards.isEmpty { Text("Suggested lines").sectionTitle().padding(.top, 12) }
            grid(moreCards)
            if !moreStops.isEmpty {
                Text("Suggested stops").sectionTitle().padding(.top, 12)
                ForEach(moreStops) { row in StopCard(row: row) { show(row.stop) } }
            }
        }
    }
    @ViewBuilder private func grid(_ cards: [LineCard]) -> some View {
        if !cards.isEmpty {
            VStack(spacing: 8) {
                ForEach(Array(stride(from: 0, to: cards.count, by: columns)), id: \.self) { LineCardRow(cards: cards, start: $0, columns: columns, onName: show) }
            }
        }
    }
    @ViewBuilder private func locate(_ why: String) -> some View {
        Note(text: model.locationError.isEmpty ? why : model.locationError)
        if model.locationDenied { SettingsButton() } else { Button(model.locating ? "Locating…" : "Use my location") { model.useMyLocation() }.buttonStyle(BoxButton(selected: true)) }
    }
    private func show(_ stop: Stop) { model.choose(lat: stop.lat, lon: stop.lon, name: stop.name) }
}

struct LinesView: View {
    @Environment(AppModel.self) private var model
    @State private var lines: [LineSummary] = []
    @State private var error = ""
    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.linePath) {
            Page(refresh: load) {
                Note(text: lines.isEmpty ? (error.isEmpty ? "Loading lines…" : error) : "")
                ForEach(Logic.groupLines(lines), id: \.title) { group in
                    Text(group.title).sectionTitle().padding(.top, 8)
                    VStack(spacing: 8) {
                        ForEach(group.lines) { l in
                            HStack(spacing: 0) {
                                NavigationLink(value: l.id) {
                                    HStack(spacing: 12) {
                                        RouteBadge(route: model.route(l.id))
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(Logic.lineName(l.long)).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
                                            if !l.running { Text("Not running right now").font(.caption).foregroundStyle(Color.soft) }
                                        }
                                        Spacer(minLength: 0)
                                    }.padding(.leading, 12).frame(minHeight: 54).contentShape(.rect)
                                }.buttonStyle(.plain)
                                StarButton(key: Logic.wholeLine(l.id), what: "the whole \(l.name) line").padding(.trailing, 4)
                            }.card()
                        }
                    }
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { LineView(route: $0) }
        }
        .task { while !Task.isCancelled { await load(); try? await Task.sleep(for: .seconds(lines.isEmpty ? 10 : 120)) } }
    }
    private func load() async {
        do { lines = try await API.lines(); error = "" } catch { if !Task.isCancelled { self.error = "Couldn't load the lines. Trying again shortly." } }
    }
}

struct LineView: View {
    @Environment(AppModel.self) private var model
    let route: String
    @State private var detail: LineDetail?
    @State private var dir: Int?
    @State private var error = ""

    var body: some View {
        let r = model.route(route), shown = detail?.directions.first { $0.dir == dir } ?? detail?.directions.first
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    RouteBadge(route: r)
                    HStack(spacing: 0) { Text(Logic.lineName(r.long)).font(.title2.weight(.bold)).accessibilityAddTraits(.isHeader); StarButton(key: Logic.wholeLine(route), what: "the whole \(r.name) line") }
                }.padding(.vertical, 4)
                Note(text: error.isEmpty ? (detail == nil ? "Loading stops…" : shown == nil ? "Not running right now." : "") : error)
                if let detail, let shown {
                    HStack(spacing: 8) {
                        ForEach(detail.directions, id: \.dir) { d in
                            let on = d.dir == shown.dir
                            Button { dir = d.dir } label: {
                                VStack(alignment: .leading, spacing: 1) { Text(d.dest).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading); Text(directionName(d.dir)).font(.caption).opacity(0.8) }
                                    .padding(.horizontal, 12).padding(.vertical, 8).frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
                                    .foregroundStyle(on ? Color.white : .ink).card(on ? .ink : .edge, fill: on ? .ink : .card).contentShape(.rect)
                            }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
                        }
                    }.fixedSize(horizontal: false, vertical: true)
                    let rows = shown.stops.map { StopRow(stop: Stop(code: $0.code, name: $0.name, lat: $0.lat, lon: $0.lon), lines: [Line(route: route, dir: shown.dir)]) }
                    AlertPanel(alerts: Logic.wideAlerts(detail.alerts, for: rows))
                    LazyVStack(spacing: 0) {
                        ForEach(Array(shown.stops.enumerated()), id: \.offset) { i, s in
                            if i > 0 { Rule() }
                            let notices = Logic.stopAlerts(detail.alerts, at: rows[i])
                            Button { model.choose(lat: s.lat, lon: s.lon, name: s.name) } label: {
                                HStack {
                                    Text(s.name).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
                                    Spacer()
                                    if let t = s.t { let m = Logic.minutes(until: t, now: model.now); Text(m == 0 ? "Now" : "\(m) min").font(.footnote.weight(s.live == true ? .semibold : .regular)).monospacedDigit().foregroundStyle(s.live == true ? Color.live : .soft) }
                                }.padding(.horizontal, 14).frame(minHeight: 48).contentShape(.rect)
                            }.buttonStyle(.plain).accessibilityHint("Shows departures near here")
                            if !notices.isEmpty { StopNotices(alerts: notices).padding(.horizontal, 14).padding(.bottom, 12) }
                        }
                    }.card()
                }
            }.padding(.horizontal, 12).padding(.vertical, 12)
        }
        .foregroundStyle(Color.ink)
        .background(Color.page)
        .navigationTitle("Line \(r.name)").navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { while !Task.isCancelled { await load(); try? await Task.sleep(for: .seconds(30)) } }
    }
    private func load() async {
        do { detail = try await API.line(route); error = "" } catch {
            if !Task.isCancelled { self.error = detail == nil ? "Couldn't load this line. Trying again shortly." : "Couldn't refresh. These times may be out of date." }
        }
    }
}

struct AlertsView: View {
    @State private var alerts: [ServiceAlert]?
    @State private var note = "Loading alerts…"
    @State private var pending = false
    var body: some View {
        Page(refresh: load) {
            Note(text: note)
            if let alerts {
                group("Lines", alerts.filter { $0.general != true })
                group("All of Muni", alerts.filter { $0.general == true })
                if alerts.isEmpty { Note(text: "No general alerts right now.") }
                Note(text: "Closed or moved stops are listed with the stop, under Nearby and Lines.").padding(.top, 8)
            }
        }
        .task { while !Task.isCancelled { await load(); try? await Task.sleep(for: .seconds(pending ? 3 : 60)) } }
    }
    @ViewBuilder private func group(_ title: String, _ list: [ServiceAlert]) -> some View {
        if !list.isEmpty {
            Text(title).sectionTitle().padding(.top, 8)
            VStack(spacing: 0) { ForEach(Array(list.enumerated()), id: \.offset) { i, a in if i > 0 { Rule() }; AlertRow(alert: a).padding(.horizontal, 14).padding(.vertical, 12) } }.card()
        }
    }
    private func load() async {
        do {
            let answer = try await API.alerts()
            pending = answer.pending
            if let found = answer.alerts { alerts = found; note = "" } else { note = pending ? "Loading alerts…" : "Alerts aren't available right now. Trying again shortly." }
        } catch { if !Task.isCancelled { note = alerts == nil ? "Couldn't load alerts. Trying again shortly." : "Couldn't refresh. These alerts may be out of date." } }
    }
}
