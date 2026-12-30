import Foundation

// The rules for which stops and buses to show, matching public/logic.js on the website.

enum SortOrder: String, CaseIterable, Sendable { case distance = "Distance", soonest = "Soonest", line = "Line" }

/// A stop in a list: what's due there, or just some of its lines.
struct StopRow: Identifiable, Hashable, Sendable {
    let stop: Stop
    var dist: Double?
    var lines: [Line] = []
    /// Starred lines with nothing due soon.
    var idle: [Line] = []
    var known = true
    /// False when only some of its lines are listed.
    var whole = true
    var byLine = false
    var id: String { byLine ? "\(stop.code)|\((lines.first ?? idle.first)?.serviceKey ?? "")" : stop.code }
    var routes: Set<String> { Set((lines + idle).map(\.route)) }
}

struct BoardCard: Identifiable, Hashable, Sendable {
    struct Row: Hashable, Sendable { let stop: Stop, dir: Int, line: Line? }
    let route: String, whole: Bool
    /// Nil while loading, or with no location to find the closest stops from.
    let rows: [Row]?
    var id: String { route }
}

enum Logic {
    static func metres(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
        let r = Double.pi / 180
        let a = pow(sin((lat2 - lat1) * r / 2), 2) + cos(lat1 * r) * cos(lat2 * r) * pow(sin((lon2 - lon1) * r / 2), 2)
        return 12_742_000 * asin(sqrt(a))
    }
    static func metres(_ o: Origin, _ s: Stop) -> Double { metres(o.lat, o.lon, s.lat, s.lon) }

    static func distanceText(_ m: Double) -> String {
        let ft = m * 3.28084
        return ft < 1000 ? "\(max(10, Int((ft / 10).rounded()) * 10)) ft" : String(format: "%.1f mi", m / 1609.344)
    }
    /// Streets don't run straight, so pad the straight-line distance by 25%.
    static func walkMinutes(_ m: Double) -> Int { max(1, Int((m * 1.25 / 80).rounded())) }
    static func minutes(until t: Double, now: Double) -> Int { max(0, Int(((t - now) / 60_000).rounded(.down))) }

    static func nearby(_ stops: [Stop], _ origin: Origin, radius: Double = .infinity, max: Int = 40) -> [StopRow] {
        Array(stops.map { StopRow(stop: $0, dist: metres(origin, $0)) }.filter { $0.dist! <= radius }.sorted { $0.dist! < $1.dist! }.prefix(max))
    }

    /// Drops departed vehicles so the countdown stays right between refreshes.
    static func upcoming(_ lines: [Line], now: Double) -> [Line] {
        lines.map { l in Line(route: l.route, dir: l.dir, times: l.times.filter { $0.t > now - 30_000 }) }
            .filter { !$0.times.isEmpty }.sorted { $0.times[0].t < $1.times[0].t }
    }

    static func sortSoonest(_ rows: [StopRow]) -> [StopRow] {
        func soonest(_ r: StopRow) -> Double { r.lines.first?.times.first?.t ?? .infinity }
        return rows.sorted { soonest($0) == soonest($1) ? ($0.dist ?? 0) < ($1.dist ?? 0) : soonest($0) < soonest($1) }
    }

    /// Nearest first, only the stops that are the closest for some line and direction
    /// with something due, each with just those lines.
    static func closestStops(_ rows: [StopRow]) -> [StopRow] {
        var seen = Set<String>()
        return rows.sorted { ($0.dist ?? 0) < ($1.dist ?? 0) }.compactMap { r in
            var r = r
            r.lines = r.lines.filter { seen.insert($0.serviceKey).inserted }
            r.whole = false
            return r.lines.isEmpty ? nil : r
        }
    }

    /// The same, one entry per line and direction: by line, inbound before outbound.
    static func closestByLine(_ rows: [StopRow], name: (String) -> String) -> [StopRow] {
        closestStops(rows).flatMap { r in r.lines.map { StopRow(stop: r.stop, dist: r.dist, lines: [$0], whole: false, byLine: true) } }
            .sorted { a, b in
                let (x, y) = (a.lines[0], b.lines[0])
                return x.route == y.route ? x.dir > y.dir : name(x.route).localizedStandardCompare(name(y.route)) == .orderedAscending
            }
    }

    /// The stops worth asking about for those views: the nearest ones, plus the
    /// closest stop on every other line in range.
    static func stopsForLines(_ stops: [Stop], _ origin: Origin, radius: Double) -> [StopRow] {
        var seen = Set<String>()
        return nearby(stops, origin, radius: radius, max: .max).enumerated().filter { i, r in
            let fresh = r.stop.serves.filter { seen.insert($0).inserted }
            return i < 40 || !fresh.isEmpty
        }.map(\.element)
    }

    /// The stop meant by a tap on the map. `listed` stops have the big dots, so a tap
    /// on one of those wins over the small dots crowded around it.
    static func tappedStop(_ stops: [Stop], listed: [Stop], gap: (Stop) -> Double) -> Stop? {
        func closest(_ list: [Stop], _ within: Double) -> Stop? {
            list.map { ($0, gap($0)) }.filter { $0.1 <= within }.min { $0.1 < $1.1 }?.0
        }
        return closest(listed, 14) ?? closest(stops, 24) ?? closest(listed, 30)
    }

    // MARK: Search

    private static func words(_ s: String) -> [String] {
        let skip: Set = ["and", "at", "st", "street", "ave", "avenue"]
        return s.lowercased().split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }.map(String.init).filter { !skip.contains($0) }
    }

    static func searchStops(_ stops: [Stop], _ query: String, limit: Int = 6) -> [Stop] {
        let q = words(query), code = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return [] }
        var seen = Set<String>(), out: [Stop] = []
        for s in stops {
            let have = words(s.name)
            guard s.code == code || q.allSatisfy({ w in have.contains { $0.hasPrefix(w) } }), seen.insert(s.name).inserted else { continue }
            out.append(s)
            if out.count == limit { break }
        }
        return out
    }

    /// Stops and places in one list. A corner that is also a stop's name is listed once.
    static func mergeMatches(_ query: String, _ stops: [Stop], _ places: [Place]) -> [Place] {
        func key(_ name: String) -> String { words(name).sorted().joined(separator: " ") }
        let named = Set(stops.map { key($0.name) })
        let extra = places.filter { $0.kind != "Corner" || !named.contains(key($0.name)) }
        let near = stops.map { Place(kind: "Stop", name: $0.name, lat: $0.lat, lon: $0.lon) }
        // "2300 mission" is an address; "24th & church" is more likely a stop
        if query.range(of: #"^\s*\d+\s+\S"#, options: .regularExpression) != nil { return extra + near.prefix(2) }
        return Array(near.prefix(extra.isEmpty ? 6 : 4)) + extra.prefix(4)
    }

    // MARK: Names and groups

    /// "O'SHAUGHNESSY-18TH ST" -> "O'Shaughnessy-18th St"
    static func lineName(_ s: String) -> String {
        var out = "", up = true
        for ch in s.lowercased() {
            out += up ? ch.uppercased() : String(ch)
            up = ch.isWhitespace || "-('".contains(ch) || (out.hasSuffix("Mc") && (out.count == 2 || !out.dropLast(2).last!.isLetter))
        }
        return out.replacingOccurrences(of: #"\bBart\b"#, with: "BART", options: .regularExpression)
    }

    static func groupLines(_ lines: [LineSummary]) -> [(title: String, lines: [LineSummary])] {
        let titles = ["Metro and streetcars", "Cable cars", "Rapid and express buses", "Buses", "Night and substitute buses"]
        func group(_ l: LineSummary) -> Int {
            if l.type == 0 { return 0 }
            if l.type == 5 { return 1 }
            if "\(l.name) \(l.long)".range(of: "OWL|BUS", options: .regularExpression) != nil { return 4 }
            return l.name.range(of: #"\d[A-Z]+$"#, options: .regularExpression) != nil ? 2 : 3
        }
        let groups = Dictionary(grouping: lines, by: group)
        return titles.indices.compactMap { i in
            groups[i].map { (titles[i], $0.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) }
        }
    }

    // MARK: Favorites: "code" for a stop, "code|route|dir" for a line there, "line:route" for a whole line

    static func lineKey(_ code: String, _ line: Line) -> String { "\(code)|\(line.serviceKey)" }
    static func wholeLine(_ route: String) -> String { "line:\(route)" }
    static func starredLines(_ favorites: [String]) -> [String] { favorites.filter { $0.hasPrefix("line:") }.map { String($0.dropFirst(5)) } }
    private static func parts(_ key: String) -> (code: String, line: Line?) {
        let p = key.split(separator: "|").map(String.init)
        return (p[0], p.count == 3 ? Int(p[2]).map { Line(route: p[1], dir: $0) } : nil)
    }

    /// Starred stops in the order they were starred, with all or only the starred lines.
    static func favoriteStops(_ favorites: [String], stop: (String) -> Stop?, linesAt: (String) -> [Line]?) -> [StopRow] {
        let favs = Set(favorites)
        var seen = Set<String>()
        return favorites.filter { !$0.hasPrefix("line:") && !$0.isEmpty }.map { parts($0).code }.filter { seen.insert($0).inserted }.compactMap { code in
            guard let stop = stop(code) else { return nil }
            let whole = favs.contains(code), due = linesAt(code)
            let lines = (due ?? []).filter { whole || favs.contains(lineKey(code, $0)) }
            let here = Set(lines.map(\.serviceKey))
            let idle = due == nil ? [] : favorites.map(parts).filter { $0.code == code }.compactMap(\.line).filter { !here.contains($0.serviceKey) }
            return StopRow(stop: stop, lines: lines, idle: idle, known: due != nil, whole: whole)
        }
    }

    /// The few closest stops where you can board a line in one direction. Some stops
    /// are only on a line's rarer trips, so one isn't enough.
    private static func boardingStops(_ stops: [Stop], _ origin: Origin, _ route: String, _ dir: Int) -> [StopRow] {
        nearby(stops.filter { $0.serves.contains("\(route)|\(dir)") }, origin, max: 3)
    }

    static func favoriteLineStops(_ favorites: [String], _ stops: [Stop], _ origin: Origin) -> Set<String> {
        Set(starredLines(favorites).flatMap { route in [1, 0].flatMap { boardingStops(stops, origin, route, $0).map(\.stop.code) } })
    }

    /// Each starred line inbound then outbound, at its closest stop with something due,
    /// or the closest of all, with the line in `idle`, when nothing is.
    static func favoriteLines(_ favorites: [String], _ stops: [Stop], _ origin: Origin, linesAt: (String) -> [Line]?) -> [StopRow] {
        starredLines(favorites).flatMap { route in
            [1, 0].compactMap { dir -> StopRow? in
                let close = boardingStops(stops, origin, route, dir)
                guard !close.isEmpty, close.allSatisfy({ linesAt($0.stop.code) != nil }) else { return nil } // one-way, or still loading
                for s in close {
                    if let line = linesAt(s.stop.code)?.first(where: { $0.route == route && $0.dir == dir }) {
                        return StopRow(stop: s.stop, dist: s.dist, lines: [line], whole: false, byLine: true)
                    }
                }
                return StopRow(stop: close[0].stop, dist: close[0].dist, idle: [Line(route: route, dir: dir)], whole: false, byLine: true)
            }
        }
    }

    /// The arrival board: the few starred buses that stop closest to `origin`, nearest
    /// first, one card each. Without an origin, in the order they were starred.
    static func boardCards(_ favorites: [String], _ stops: [Stop], _ origin: Origin?, linesAt: (String) -> [Line]?, max: Int = 4) -> [BoardCard] {
        let whole = Set(starredLines(favorites))
        var order: [String] = [], spots: [String: [(stop: Stop, dir: Int)]] = [:]
        for key in favorites where !key.isEmpty {
            if key.hasPrefix("line:") {
                let route = String(key.dropFirst(5))
                if spots.updateValue([], forKey: route) == nil { order.append(route) }
                continue
            }
            let (code, line) = parts(key)
            guard let line, let stop = stops.first(where: { $0.code == code }) else { continue } // a whole stop isn't one bus
            if spots[line.route] == nil { order.append(line.route); spots[line.route] = [] }
            if !whole.contains(line.route) { spots[line.route]!.append((stop, line.dir)) }
        }
        if let origin {
            let gaps = Dictionary(uniqueKeysWithValues: order.map { route -> (String, Double) in
                let gaps = whole.contains(route) ? [1, 0].flatMap { boardingStops(stops, origin, route, $0).compactMap(\.dist) } : spots[route]!.map { metres(origin, $0.stop) }
                return (route, gaps.min() ?? .infinity)
            })
            order = order.enumerated().sorted { gaps[$0.element]! == gaps[$1.element]! ? $0.offset < $1.offset : gaps[$0.element]! < gaps[$1.element]! }.map(\.element)
        }
        return order.prefix(max).map { route in
            if whole.contains(route) {
                let rows = origin.map { favoriteLines([wholeLine(route)], stops, $0, linesAt: linesAt) } ?? []
                return BoardCard(route: route, whole: true, rows: rows.isEmpty ? nil : rows.map { .init(stop: $0.stop, dir: ($0.lines.first ?? $0.idle[0]).dir, line: $0.lines.first) })
            }
            let mine = spots[route]!
            guard mine.allSatisfy({ linesAt($0.stop.code) != nil }) else { return BoardCard(route: route, whole: false, rows: nil) }
            return BoardCard(route: route, whole: false, rows: mine.prefix(2).map { s in
                .init(stop: s.stop, dir: s.dir, line: linesAt(s.stop.code)?.first { $0.route == route && $0.dir == s.dir })
            })
        }
    }

    // MARK: Alerts

    /// A stop's own notices sit with the stop; the panel is for everything wider.
    static func stopAlerts(_ alerts: [ServiceAlert], at row: StopRow) -> [ServiceAlert] {
        alerts.filter { a in
            a.wide != true && a.stops?.contains(row.stop.code) == true && (row.whole || a.routes.isEmpty || a.routes.contains { row.routes.contains($0) })
        }
    }
    static func wideAlerts(_ alerts: [ServiceAlert], for rows: [StopRow]) -> [ServiceAlert] {
        let codes = Set(rows.map(\.stop.code)), routes = rows.reduce(into: Set<String>()) { $0.formUnion($1.routes) }
        guard !rows.isEmpty else { return [] }
        return alerts.filter { a in
            a.wide == true && (a.stops ?? []).coversAny(of: codes) && (a.routes.isEmpty || a.routes.contains { routes.contains($0) })
        }
    }

    // MARK: Directions

    /// From a searched address we pass the start; from GPS the maps app uses its own, fresher fix.
    static func walkingURLs(from origin: Origin, to stop: Stop) -> (apple: URL, google: URL) {
        let from = String(format: "%.5f,%.5f", origin.lat, origin.lon), to = "\(stop.lat),\(stop.lon)", searched = origin.label != nil
        var apple = URLComponents(string: "https://maps.apple.com/")!, google = URLComponents(string: "https://www.google.com/maps/dir/")!
        apple.queryItems = (searched ? [.init(name: "saddr", value: from)] : []) + [.init(name: "daddr", value: to), .init(name: "dirflg", value: "w")]
        google.queryItems = [.init(name: "api", value: "1"), .init(name: "travelmode", value: "walking")] + (searched ? [.init(name: "origin", value: from)] : []) + [.init(name: "destination", value: to)]
        return (apple.url!, google.url!)
    }
}

private extension Array where Element == String {
    /// Naming no stops covers them all; otherwise one of them has to be listed.
    func coversAny(of codes: Set<String>) -> Bool { isEmpty || contains { codes.contains($0) } }
}
