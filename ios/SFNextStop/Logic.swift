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
    /// The line is starred at this very stop.
    var starredHere = false
    var id: String { byLine ? "\(stop.code)|\((lines.first ?? idle.first)?.serviceKey ?? "")" : stop.code }
    var routes: Set<String> { Set((lines + idle).map(\.route)) }
}

/// A line at its closest stop, in one direction or both.
struct LineCard: Identifiable, Hashable, Sendable {
    let route: String
    var rows: [StopRow]
    var id: String { rows.map(\.id).joined(separator: " ") }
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

    /// By-line rows as cards, one a line.
    static func lineCards(_ rows: [StopRow]) -> [LineCard] {
        rows.reduce(into: []) { cards, r in
            let route = r.lines[0].route
            if cards.last?.route == route { cards[cards.count - 1].rows.append(r) } else { cards.append(LineCard(route: route, rows: [r])) }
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

    /// The stop meant by a tap on the map: the nearest one within a fingertip.
    static func tappedStop(_ stops: [Stop], gap: (Stop) -> Double) -> Stop? {
        stops.map { ($0, gap($0)) }.filter { $0.1 <= 24 }.min { $0.1 < $1.1 }?.0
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

    /// What else to star, written as favorites are: the closest lines and stops that aren't
    /// yet. There are spare lines, as some of them won't be running.
    static func suggestions(_ stops: [Stop], _ origin: Origin, _ favorites: [String], count: Int = 5) -> [String] {
        let close = nearby(stops, origin, radius: 5000, max: .max)
        var lines: [String] = []
        for s in close where lines.count < count * 2 {
            for key in s.stop.serves {
                let line = wholeLine(String(key.prefix { $0 != "|" }))
                if !lines.contains(line), !favorites.contains(line) { lines.append(line) }
            }
        }
        return Array(lines.prefix(count * 2)) + close.lazy.map(\.stop.code).filter { !favorites.contains($0) }.prefix(count)
    }
    /// The first few suggested lines with something due.
    static func runningCards(_ cards: [LineCard], count: Int = 5) -> [LineCard] {
        Array(cards.filter { $0.rows.contains { !$0.lines.isEmpty } }.prefix(count))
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

    /// Every starred line as a card, in the order they were starred: a whole line at its
    /// closest stops, plus any stops where it's starred alone. Leaves out what's still loading.
    static func favoriteCards(_ favorites: [String], _ stops: [Stop], _ origin: Origin?, linesAt: (String) -> [Line]?) -> [LineCard] {
        var cards: [LineCard] = []
        func add(_ route: String, _ row: StopRow) {
            let c = cards.firstIndex { $0.route == route } ?? { cards.append(LineCard(route: route, rows: [])); return cards.count - 1 }()
            if let r = cards[c].rows.firstIndex(where: { $0.id == row.id }) { cards[c].rows[r].starredHere = row.starredHere || cards[c].rows[r].starredHere } else { cards[c].rows.append(row) }
        }
        for key in favorites where !key.isEmpty {
            if key.hasPrefix("line:") {
                if let origin { for row in favoriteLines([key], stops, origin, linesAt: linesAt) { add(String(key.dropFirst(5)), row) } }
                continue
            }
            let (code, starred) = parts(key)
            guard let starred, let stop = stops.first(where: { $0.code == code }), let due = linesAt(code) else { continue }
            let line = due.first { $0.serviceKey == starred.serviceKey }
            add(starred.route, StopRow(stop: stop, dist: origin.map { metres($0, stop) }, lines: line.map { [$0] } ?? [], idle: line == nil ? [starred] : [], whole: false, byLine: true, starredHere: true))
        }
        return cards.map { c in // inbound first
            LineCard(route: c.route, rows: [1, 0].flatMap { dir in c.rows.filter { ($0.lines.first ?? $0.idle[0]).dir == dir } })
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
