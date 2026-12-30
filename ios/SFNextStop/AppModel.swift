import CoreLocation
import Observation
import SwiftUI

@MainActor @Observable
final class AppModel {
    enum Tab: Hashable { case nearby, favorites, lines, alerts }
    struct Ahead { var vehicle = "", stops: [StopAhead]?, failed = false }

    var tab = Tab.nearby
    var linePath: [String] = []

    // The network
    private(set) var stops: [Stop] = []
    private(set) var stopByCode: [String: Stop] = [:]
    private var routes: [String: Route] = [:]
    private(set) var routeLines: [RouteLine] = []
    private(set) var loadError = ""

    // Where to look from
    private(set) var origin: Origin?
    private(set) var gps: Origin?
    private(set) var locationError = ""
    private(set) var locating = false
    private var following = false
    private let locator = Locator()

    // How to list it
    private(set) var sort: SortOrder
    private(set) var closestOnly: Bool
    private(set) var radius: Double
    /// The distance the map is framed for. A stop tapped further out widens the list, not the map.
    private(set) var mapRadius: Double
    var mapShown: Bool { didSet { save(mapShown, "mapShown") } }

    /// The stop marked on the map and in the list.
    var chosen: String?
    /// Set to a stop's row to scroll there; bumped each time so repeats count.
    private(set) var scrollTarget: (code: String, count: Int)?
    /// Bumped to go back to the start of the list.
    private(set) var restarts = 0
    private var pinned: String?

    private(set) var favorites: [String]

    // What's due
    private(set) var near: [StopRow] = []
    private(set) var board: Board?
    private(set) var boardError = ""
    private(set) var ahead: [String: Ahead] = [:]
    private(set) var now = Date.now.timeIntervalSince1970 * 1000
    private var skew = 0.0 // server clock minus ours
    private var request = 0

    private let defaults = UserDefaults.standard
    private func save(_ value: Any, _ key: String) { defaults.set(value, forKey: key) }

    init() {
        sort = defaults.string(forKey: "sort").flatMap(SortOrder.init) ?? .distance
        closestOnly = defaults.object(forKey: "closestOnly") as? Bool ?? true
        let saved = defaults.double(forKey: "radius")
        let metres = Self.radii.contains { $0.metres == saved } ? saved : 400
        radius = metres
        mapRadius = metres
        mapShown = defaults.object(forKey: "mapShown") as? Bool ?? true
        favorites = defaults.stringArray(forKey: "favorites") ?? []
        locator.changed = { [weak self] in self?.locationChanged($0) }
    }

    static let radii: [(name: String, metres: Double)] = [("¼ mile", 400), ("½ mile", 800), ("1 mile", 1600)]

    // MARK: Running

    /// Runs while the app is in front: ticks the countdowns and refreshes twice a minute.
    func run() async {
        if locator.allowed, !following, origin == nil { useMyLocation(asked: false) }
        await loadNetwork()
        refresh()
        var ticks = 0
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            now = Date.now.timeIntervalSince1970 * 1000 + skew
            ticks += 1
            if ticks % 6 == 0 {
                if stops.isEmpty { await loadNetwork() }
                refresh()
            }
        }
    }

    private func loadNetwork() async {
        guard stops.isEmpty else { return }
        do {
            let n = try await API.network()
            stops = n.stops
            stopByCode = Dictionary(n.stops.map { ($0.code, $0) }) { a, _ in a }
            routes = n.routes
            loadError = ""
            pickStops()
            if let frame = n.mapFrame { routeLines = (try? await API.routeLines(frame)) ?? [] }
        } catch {
            if !Task.isCancelled { loadError = "Couldn't load the stop list. Check your connection. Trying again shortly." }
        }
    }

    func route(_ id: String) -> Route { routes[id] ?? Route(name: id, long: "") }

    // MARK: Location

    /// `asked` is false when it starts by itself, which leaves the arrival board in view.
    func useMyLocation(asked: Bool = true) {
        following = true
        locationError = ""
        locating = true
        clearChoice()
        if asked { restart() }
        if let gps { origin = gps; locating = false; pickStops() }
        locator.start()
    }

    private func locationChanged(_ update: Locator.Update) {
        locating = false
        switch update {
        case .found(let c):
            let moved = gps.map { Logic.metres($0.lat, $0.lon, c.latitude, c.longitude) > 15 } ?? true
            guard moved else { return }
            gps = Origin(lat: c.latitude, lon: c.longitude)
            locationError = ""
            if following { origin = gps; pickStops() } else { refresh() } // the arrival board follows you
        case .denied:
            following = false
            locationError = "Location is off for this app. Turn it on in Settings, or search for an address."
        case .failed:
            if gps == nil { locationError = "Couldn't find your location. Try again, or search for an address." }
        }
    }
    var locationDenied: Bool { locator.denied }

    /// Shows the departures around somewhere else.
    func choose(lat: Double, lon: Double, name: String) {
        following = false
        locating = false
        locationError = ""
        clearChoice()
        ahead = [:]
        origin = Origin(lat: lat, lon: lon, label: name)
        tab = .nearby
        restart()
        pickStops()
    }
    private func restart() { mapRadius = radius; restarts += 1 }
    private func clearChoice() { chosen = nil; pinned = nil; scrollTarget = nil }

    // MARK: The nearby list

    func setRadius(_ metres: Double) { radius = metres; mapRadius = metres; save(metres, "radius"); pickStops() }
    func setSort(_ order: SortOrder) { sort = order; save(order.rawValue, "sort"); pickStops() }
    func setClosestOnly(_ on: Bool) { closestOnly = on; save(on, "closestOnly"); pickStops() }

    private func pickStops() {
        guard let origin, !stops.isEmpty else { return }
        let before = near.map(\.stop.code)
        near = sort == .line || onlyClosest ? Logic.stopsForLines(stops, origin, radius: radius) : Logic.nearby(stops, origin, radius: radius)
        if let pinned, let stop = stopByCode[pinned], !near.contains(where: { $0.stop.code == pinned }) {
            near += Logic.nearby([stop], origin, radius: radius)
        }
        if near.map(\.stop.code) != before || board == nil { refresh() }
    }
    var onlyClosest: Bool { sort == .distance && closestOnly }

    func linesAt(_ code: String) -> [Line]? { board?.stops[code].map { Logic.upcoming($0, now: now) } }

    /// The list as shown.
    var nearbyRows: [StopRow] {
        let rows = near.map { r in
            var r = r
            let due = linesAt(r.stop.code)
            r.lines = due ?? []
            r.known = due != nil
            return r
        }
        if onlyClosest { return Logic.closestStops(rows) }
        switch sort {
        case .distance: return rows
        case .soonest: return Logic.sortSoonest(rows)
        case .line: return Logic.closestByLine(rows) { route($0).name }
        }
    }

    func nearbyStatus(_ rows: [StopRow]) -> String {
        if !loadError.isEmpty { return loadError }
        if !boardError.isEmpty { return boardError }
        guard let origin else { return locationError.isEmpty ? (locating ? "Finding your location…" : "") : locationError }
        if stops.isEmpty { return "Loading stops…" }
        if near.isEmpty {
            guard let closest = Logic.nearby(stops, origin, max: 1).first, let far = closest.dist else { return "" }
            return "No stops in range. The closest is \(closest.stop.name), \(Logic.distanceText(far)) away."
                + (far > 5000 ? " This app only covers San Francisco, but you can search for an address above." : "")
        }
        guard let board, near.contains(where: { board.stops[$0.stop.code] != nil }) else { return "Loading departures…" }
        if let note = liveNote { return note }
        return rows.isEmpty ? "Nothing due nearby in the next 90 minutes." : ""
    }
    var liveNote: String? {
        guard let board, !board.live else { return nil }
        return board.livePending ? "Showing scheduled times while live predictions load…" : "Live predictions are unavailable right now, so these are scheduled times."
    }

    /// Lists a stop tapped on the map, loosening whatever hides it, and scrolls to it.
    func reveal(_ stop: Stop) {
        guard let origin else { return }
        if !nearbyRows.contains(where: { $0.stop.code == stop.code }) {
            let dist = Logic.metres(origin, stop)
            guard let reach = Self.radii.first(where: { $0.metres >= dist })?.metres else { // too far to list: look from there instead
                choose(lat: stop.lat, lon: stop.lon, name: stop.name)
                chosen = stop.code
                return
            }
            pinned = stop.code
            // These follow the tap, not a lasting choice, so they aren't saved.
            if reach > radius { radius = reach }
            if sort == .line { sort = .distance }
            closestOnly = false
            pickStops()
        }
        chosen = stop.code
        scrollTarget = (stop.code, (scrollTarget?.count ?? 0) + 1)
    }

    // MARK: Favorites

    func isFavorite(_ key: String) -> Bool { favorites.contains(key) }
    func toggleFavorite(_ key: String) {
        if let i = favorites.firstIndex(of: key) { favorites.remove(at: i) } else { favorites.append(key) }
        save(favorites, "favorites")
        refresh()
    }
    var boardPlace: Origin? { gps ?? origin }
    var boardCards: [BoardCard] { stops.isEmpty ? [] : Logic.boardCards(favorites, stops, boardPlace, linesAt: linesAt) }
    var favoriteLineRows: [StopRow] { origin.map { Logic.favoriteLines(favorites, stops, $0, linesAt: linesAt) } ?? [] }
    var favoriteStopRows: [StopRow] {
        Logic.favoriteStops(favorites, stop: { stopByCode[$0] }, linesAt: linesAt).map { r in
            var r = r
            r.dist = origin.map { Logic.metres($0, r.stop) }
            return r
        }
    }

    // MARK: Fetching

    private var wanted: [String] {
        var codes = near.map(\.stop.code)
        codes += favorites.compactMap { $0.hasPrefix("line:") ? nil : $0.split(separator: "|").first.map(String.init) }.filter { stopByCode[$0] != nil }
        for place in [boardPlace, origin].compactMap({ $0 }) { codes += Logic.favoriteLineStops(favorites, stops, place).sorted() }
        var seen = Set<String>()
        return codes.filter { seen.insert($0).inserted }
    }

    func refresh() { Task { await refreshNow() } }
    func refreshNow() async {
        let codes = wanted
        guard !codes.isEmpty else { return }
        request += 1
        let mine = request
        do {
            let fresh = try await API.board(codes)
            guard mine == request else { return } // a newer request has taken over
            board = fresh
            skew = fresh.now - Date.now.timeIntervalSince1970 * 1000
            now = fresh.now
            boardError = ""
            for key in ahead.keys { loadAhead(key) }
            if fresh.livePending {
                Task { try? await Task.sleep(for: .seconds(5)); if mine == request { refresh() } }
            }
        } catch {
            guard mine == request, !Task.isCancelled else { return }
            boardError = board == nil ? "Couldn't load departures. Trying again shortly." : "Couldn't refresh. These times may be out of date. Trying again shortly."
        }
    }

    // MARK: The stops ahead of a vehicle

    func toggleAhead(_ key: String) {
        if ahead.removeValue(forKey: key) == nil { ahead[key] = Ahead(); loadAhead(key) }
    }
    private func loadAhead(_ key: String) {
        let code = String(key.prefix { $0 != "|" })
        guard let line = linesAt(code)?.first(where: { Logic.lineKey(code, $0) == key }), let first = line.times.first else { return }
        if ahead[key]?.vehicle != first.vehicle { ahead[key] = Ahead(vehicle: first.vehicle, stops: nil) }
        Task {
            let found = try? await API.ahead(stop: code, line: line, first: first)
            guard ahead[key]?.vehicle == first.vehicle else { return } // closed, or a newer vehicle leads
            if let found { ahead[key]?.stops = found }
            ahead[key]?.failed = found == nil && ahead[key]?.stops == nil
        }
    }
}

/// Core Location, reduced to "here you are" and "no".
@MainActor
final class Locator: NSObject, CLLocationManagerDelegate {
    enum Update { case found(CLLocationCoordinate2D), denied, failed }
    var changed: (Update) -> Void = { _ in }
    private let manager = CLLocationManager()
    private var wanted = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
        manager.distanceFilter = 20
    }
    var allowed: Bool { [.authorizedWhenInUse, .authorizedAlways].contains(manager.authorizationStatus) }
    var denied: Bool { [.denied, .restricted].contains(manager.authorizationStatus) }

    func start() {
        wanted = true
        if allowed { manager.startUpdatingLocation() } else if denied { changed(.denied) } else { manager.requestWhenInUseAuthorization() }
    }
    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        MainActor.assumeIsolated { if wanted && (allowed || denied) { start() } }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let c = locations.last?.coordinate else { return }
        MainActor.assumeIsolated { changed(.found(c)) }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {
        guard (error as? CLError)?.code != .locationUnknown else { return } // it keeps trying
        MainActor.assumeIsolated { changed(denied ? .denied : .failed) }
    }
}
